"""Responsive acceptance against the isolated Go fixture; never a public host."""
import json
import os
import re
from pathlib import Path
from urllib.parse import urlparse
from zipfile import ZipFile
from playwright.sync_api import expect, sync_playwright

origin = os.environ.get('FREESSL_BROWSER_ORIGIN', 'http://127.0.0.1:18090')
assert urlparse(origin).hostname == '127.0.0.1', 'fixture must stay on loopback'
output = Path(os.environ.get('FREESSL_BROWSER_OUTPUT', '../../outputs/freessl-browser')).resolve()
output.mkdir(parents=True, exist_ok=True)

def no_overflow(page):
    assert page.evaluate('document.documentElement.scrollWidth <= innerWidth'), 'horizontal overflow'

def shot(page, name):
    no_overflow(page)
    page.screenshot(path=str(output / name), full_page=True)

def goto(page, route):
    page.goto(origin + '/#/' + route)
    expect(page.locator('.cf-loading')).to_have_count(0, timeout=20000)

def login(page, context, email, opened=False):
    if not opened:
        if page.viewport_size['width'] < 680:
            page.get_by_role('button', name='展开导航', exact=True).click()
            page.locator('.cf-mobile-nav').get_by_role('button', name='登录 / 注册', exact=True).click()
        else:
            page.get_by_role('button', name='登录 / 注册', exact=True).click()
    dialog = page.get_by_role('dialog')
    dialog.get_by_label('邮箱地址').fill(email)
    dialog.get_by_role('button', name='发送验证码', exact=True).click()
    expect(dialog.get_by_label('8 位验证码')).to_be_visible()
    code = context.request.get(origin + '/_fixture/mailbox', params={'email':email}).json()['code']
    assert re.fullmatch(r'[0-9]{8}', code)
    dialog.get_by_label('8 位验证码').fill(code)
    dialog.get_by_role('button', name='验证并登录', exact=True).click()
    expect(dialog).not_to_be_visible()

def fill_application(page, name, domains, method, key='rsa2048'):
    page.get_by_label('证书名称', exact=True).fill(name)
    page.get_by_label('需要保护的域名', exact=True).fill(domains)
    page.get_by_label('密钥类型', exact=True).select_option(key)
    page.get_by_role('button', name='下一步', exact=True).click()
    expect(page.get_by_role('radio', name=re.compile('CNAME 委托'))).to_be_checked() if method=='dns_api' else None
    page.get_by_role('radio', name=re.compile({'cname':'CNAME 委托','dns_api':'DNS API 授权','manual_dns':'手动 TXT 验证'}[method])).check()
    page.get_by_role('button', name='下一步', exact=True).click()
    page.get_by_role('checkbox').last.check()

def save_zip(page, button, name):
    with page.expect_download() as download:
        button.click()
    target = output / name
    download.value.save_as(target)
    with ZipFile(target) as bundle:
        assert sorted(bundle.namelist()) == ['cert.pem','chain.pem','fullchain.pem','privkey.pem']
        assert b'PRIVATE KEY' in bundle.read('privkey.pem')

def recent_download_resume(page, context):
    """Inject an expired-auth response to test retry glue; server policy has Go tests."""
    page.clock.install()
    page.clock.fast_forward(11*60*1000)
    user = context.request.get(origin+'/api/auth/me').json()
    requests=[]
    verify_attempts=[]
    def download_route(route):
        requests.append(route.request.url)
        if len(requests)==1:
            route.fulfill(status=403,content_type='application/json',body=json.dumps({'code':'recent_login_required','message':'请重新验证邮箱后下载'}))
        else:
            route.continue_()
    def verify_route(route):
        verify_attempts.append(1)
        if len(verify_attempts)==1:
            route.fulfill(status=400,content_type='application/json',body=json.dumps({'code':'invalid_code','message':'验证码不正确，请重试'}))
        else:
            route.fulfill(status=200,content_type='application/json',body=json.dumps(user))
    page.route('**/download?file=bundle.zip',download_route)
    page.route('**/api/auth/code',lambda route:route.fulfill(status=200,content_type='application/json',body=json.dumps({'challengeId':'browser-reauth-challenge'})))
    page.route('**/api/auth/verify',verify_route)
    page.get_by_role('button',name='下载证书',exact=True).click()
    dialog=page.get_by_role('dialog')
    expect(dialog).to_be_visible()
    dialog.get_by_role('button',name='发送验证码',exact=True).click()
    dialog.get_by_label('8 位验证码').fill('12345678')
    dialog.get_by_role('button',name='验证并登录',exact=True).click()
    expect(page.get_by_role('status')).to_contain_text('验证码不正确')
    assert len(requests)==1, 'download resumed before successful verification'
    save_zip(page,dialog.get_by_role('button',name='验证并登录',exact=True),'reauth-bundle.zip')
    expect(dialog).not_to_be_visible()
    assert len(requests)==2 and requests[0]==requests[1], 'original download was not resumed'
    page.unroute('**/download?file=bundle.zip',download_route)
    page.unroute('**/api/auth/code')
    page.unroute('**/api/auth/verify',verify_route)

def run_api(browser,width,email):
    context=browser.new_context(viewport={'width':width,'height':1000},accept_downloads=True)
    page=context.new_page();errors=[]
    page.on('pageerror',lambda error:errors.append(str(error)))
    page.goto(origin)
    expect(page.get_by_role('heading',level=1)).to_have_text('免费申请 SSL 证书')
    expect(page.get_by_text('适用于常见 DNS 平台',exact=True)).to_have_count(0)
    shot(page,f'home-{width}.png')
    login(page,context,email)
    goto(page,'dns/credentials')
    platforms=[('dnspod','example.com'),('alidns','example.org'),('cloudflare','example.net')] if width==1440 else [('cloudflare','example.com')]
    for index,(provider,zone) in enumerate(platforms):
        page.get_by_role('button',name='添加授权',exact=True).click()
        dialog=page.get_by_role('dialog')
        dialog.get_by_label('授权名称').fill(f'DNS {index+1}')
        dialog.get_by_label('DNS 平台').select_option(provider)
        dialog.get_by_label('DNS 区域域名').fill(zone)
        for field in dialog.locator('input[type=password]').all():field.fill('browser-test-private-secret')
        dialog.get_by_role('button',name='加密保存授权',exact=True).click()
        expect(dialog).not_to_be_visible()
    assert 'browser-test-private-secret' not in page.locator('body').inner_text()
    page.locator('.credential-card').first.get_by_role('button',name='测试授权',exact=True).click()
    expect(page.locator('.credential-card').first.get_by_text('已验证',exact=True)).to_be_visible(timeout=20000)
    shot(page,f'credentials-{width}.png')
    goto(page,'apply')
    name=f'浏览器验收 {width}'
    domains=[domain for _,zone in platforms for domain in (zone,'*.'+zone)]
    fill_application(page,name,'\n'.join(domains),'dns_api','ec256' if width<500 else 'rsa2048')
    page.get_by_role('button',name='上一步',exact=True).click()
    page.get_by_role('button',name='上一步',exact=True).click()
    expect(page.get_by_label('需要保护的域名',exact=True)).to_have_value('\n'.join(domains))
    page.reload()
    expect(page.get_by_label('证书名称',exact=True)).to_have_value(name)
    page.get_by_role('button',name='下一步',exact=True).click()
    expect(page.get_by_role('radio',name=re.compile('DNS API 授权'))).to_be_checked()
    page.get_by_role('button',name='下一步',exact=True).click()
    page.get_by_role('checkbox').last.check()
    shot(page,f'apply-{width}.png')
    submissions=[]
    def truncate_first_response(route):
        if route.request.method!='POST':route.continue_();return
        submissions.append(route.request.headers.get('idempotency-key'))
        if len(submissions)==1:
            response=route.fetch();assert response.status==202
            route.fulfill(status=202,content_type='application/json',body='{')
        else:
            assert submissions[0] and submissions[-1]==submissions[0]
            route.continue_()
    if width==1440:page.route(origin+'/api/certificates',truncate_first_response)
    page.get_by_role('button',name='提交并自动签发',exact=True).click()
    if width==1440:
        expect(page.get_by_role('status')).to_contain_text('服务响应未完整返回')
        page.get_by_role('button',name='提交并自动签发',exact=True).click()
    expect(page.get_by_role('heading',level=1)).to_have_text(name)
    expect(page.locator('.cf-detail-heading').get_by_text('已签发',exact=True)).to_be_visible(timeout=20000)
    if width==1440:
        page.unroute(origin+'/api/certificates',truncate_first_response)
        assert len(submissions)==2
        assert len(context.request.get(origin+'/api/certificates').json())==1
    detail_url=page.url
    page.reload()
    expect(page.get_by_role('heading',level=1)).to_have_text(name)
    assert page.url==detail_url
    page.locator('.cf-tabs').get_by_role('link',name='概览',exact=True).click()
    expect(page.get_by_role('checkbox',name='自动续期',exact=True)).to_be_checked()
    page.get_by_role('checkbox',name='自动续期',exact=True).uncheck()
    expect(page.get_by_role('checkbox',name='自动续期',exact=True)).not_to_be_checked(timeout=10000)
    expect(page.get_by_text('自动续期不会替换你服务器上的证书。',exact=False)).to_be_visible()
    shot(page,f'download-{width}.png')
    page.locator('.cf-tabs').get_by_role('link',name='证书版本',exact=True).click()
    save_zip(page,page.get_by_role('button',name='下载 ZIP',exact=True),f'bundle-{width}.zip')
    page.go_back()
    expect(page.get_by_role('heading',name='证书信息',exact=True)).to_be_visible()
    if width==1440:recent_download_resume(page,context)
    goto(page,'certificates')
    expect(page.locator('.certificate-row')).to_have_count(1)
    page.get_by_label('搜索证书名称或域名').fill('missing.example')
    expect(page.get_by_text('没有找到匹配的证书。',exact=True)).to_be_visible()
    page.get_by_label('搜索证书名称或域名').fill(domains[0])
    page.get_by_label('筛选证书状态').select_option('issued')
    expect(page.locator('.certificate-row')).to_have_count(1)
    shot(page,f'certificates-{width}.png')
    if email=='admin@example.com':
        goto(page,'admin')
        expect(page.get_by_role('heading',name='运维管理',exact=True)).to_be_visible()
        expect(page.get_by_text('certificate_download',exact=True).first).to_be_visible()
        shot(page,'admin.png')
    goto(page,'guide')
    page.get_by_role('button',name='安装与续期',exact=True).click()
    expect(page.get_by_role('heading',name='下载与安装证书',exact=True)).to_be_visible()
    page.get_by_label('服务器类型').select_option('apache')
    expect(page.locator('pre')).to_contain_text('SSLCertificateFile')
    goto(page,'terms')
    expect(page.get_by_text('服务提供者：CloudFn test operator',exact=True)).to_be_visible()
    if width<680:page.get_by_role('button',name='展开导航',exact=True).click()
    page.get_by_role('button',name='退出登录',exact=True).click()
    expect(page.get_by_role('heading',level=1)).to_have_text('免费申请 SSL 证书')
    assert not errors,errors
    context.close()
    return {'width':width,'flow':'dns-api','domains':len(domains),'hashRoutingAndDraft':True,'idempotentRetry':width==1440,'recentDownloadResumes':width==1440,'passed':True}

def run_dns(browser,width,method):
    context=browser.new_context(viewport={'width':width,'height':1000},accept_downloads=True,permissions=['clipboard-read','clipboard-write'])
    page=context.new_page();errors=[]
    page.on('pageerror',lambda error:errors.append(str(error)))
    page.goto(origin)
    email=f'{method}-{width}@example.com'
    page.get_by_role('button',name='手动 DNS 验证' if method=='manual_dns' else '免密钥自动续期',exact=True).click()
    login(page,context,email,opened=True)
    assert context.request.get(origin+'/api/dns-credentials').json()==[]
    name=f'{method} 验收 {width}'
    fill_application(page,name,'example.com\n*.example.com',method)
    shot(page,f'{method}-apply-{width}.png')
    page.get_by_role('button',name='获取 TXT 验证记录' if method=='manual_dns' else '获取 CNAME 委托记录',exact=True).click()
    expect(page.get_by_role('heading',level=1)).to_have_text(name)
    expect(page.locator('.manual-txt-record').first).to_be_visible(timeout=20000)
    cert=context.request.get(origin+'/api/certificates').json()[0]
    assert cert['validationMethod']==method and cert['autoRenew']==(method=='cname')
    if method=='manual_dns':
        data=context.request.get(origin+f"/api/certificates/{cert['id']}/dns-challenges").json()
        page.get_by_role('button',name='复制记录值 1',exact=True).click()
        assert page.evaluate('navigator.clipboard.readText()')==data['records'][0]['value']
    else:
        entries=cert['delegations'];assert len(entries)==1 and not cert['bindings']
        page.get_by_role('button',name='复制 CNAME 目标 1',exact=True).click()
        assert page.evaluate('navigator.clipboard.readText()')==entries[0]['target'].rstrip('.')
    url=page.url
    page.reload()
    expect(page.locator('.manual-txt-record').first).to_be_visible(timeout=20000)
    assert page.url==url
    check=page.get_by_role('button',name='检查 TXT 并继续签发' if method=='manual_dns' else '检查 CNAME 并继续签发',exact=True)
    check.click()
    expect(page.get_by_text('尚未解析到全部 TXT' if method=='manual_dns' else '未检测到本账户指定的 CNAME',exact=False).first).to_be_visible(timeout=20000)
    expect(check).to_be_enabled(timeout=20000)
    shot(page,f'{method}-records-{width}.png')
    if method=='manual_dns':
        before=context.request.get(origin+f"/api/certificates/{cert['id']}/dns-challenges").json()
        assert before['records']==data['records']
        assert context.request.post(origin+'/_fixture/dns-records',data=data['records']).ok
    else:
        current=context.request.get(origin+f"/api/certificates/{cert['id']}").json()
        assert current['delegations'][0]['target']==entries[0]['target']
        assert context.request.post(origin+'/_fixture/cname-records',data=entries).ok
    check.click()
    expect(page.locator('.cf-detail-heading').get_by_text('已签发',exact=True)).to_be_visible(timeout=20000)
    if method=='manual_dns':expect(page.get_by_text('签发已完成，可删除下列本次添加的 TXT',exact=False)).to_be_visible(timeout=20000)
    page.locator('.cf-tabs').get_by_role('link',name='概览',exact=True).click()
    if method=='cname':expect(page.get_by_role('checkbox',name='自动续期',exact=True)).to_be_checked()
    else:expect(page.get_by_text('此证书需要手动续期',exact=False)).to_be_visible()
    save_zip(page,page.get_by_role('button',name='下载证书',exact=True),f'{method}-bundle-{width}.zip')
    shot(page,f'{method}-issued-{width}.png')
    if method=='cname':
        page.get_by_role('button',name='重新签发',exact=True).click()
        dialog=page.get_by_role('dialog')
        dialog.get_by_role('button',name='确认重新签发',exact=True).click()
        page.locator('.cf-tabs').get_by_role('link',name='证书版本',exact=True).click()
        expect(page.locator('.cf-version')).to_have_count(2,timeout=20000)
        goto(page,'dns/delegations')
        expect(page.locator('.cname-record')).to_have_count(1)
        page.get_by_role('button',name='测试委托',exact=True).click()
        expect(page.get_by_text('已验证',exact=True)).to_be_visible(timeout=20000)
        page.get_by_role('button',name='撤销委托',exact=True).click()
        page.get_by_role('dialog').get_by_role('button',name='取消',exact=True).click()
        assert context.request.get(origin+f"/api/certificates/{cert['id']}").json()['autoRenew'] is True
        page.get_by_role('button',name='撤销委托',exact=True).click()
        page.get_by_role('dialog').get_by_role('button',name='确认撤销',exact=True).click()
        expect(page.get_by_text('已停用',exact=True)).to_be_visible(timeout=20000)
        current=context.request.get(origin+f"/api/certificates/{cert['id']}").json()
        assert current['autoRenew'] is False and current['delegations'][0]['disabled'] is True
        shot(page,f'cname-revoked-{width}.png')
    assert not errors,errors
    context.close()
    return {'width':width,'flow':method,'withoutUserDNSCredentials':True,'missingDNSWaits':True,'refreshResumes':True,'copyAndDownload':True,'passed':True}

def run_layouts(browser):
    results=[]
    for width in [768,320]:
        context=browser.new_context(viewport={'width':width,'height':1000})
        page=context.new_page();errors=[]
        page.on('pageerror',lambda error:errors.append(str(error)))
        page.goto(origin)
        expect(page.get_by_role('heading',level=1)).to_have_text('免费申请 SSL 证书')
        shot(page,f'home-{width}.png')
        page.get_by_label('需要保护的域名',exact=True).fill('long-domain-for-responsive-preview.example.com')
        page.get_by_role('button',name='申请免费证书',exact=True).click()
        login(page,context,f'layout-{width}@example.com',opened=True)
        expect(page.get_by_label('需要保护的域名',exact=True)).to_have_value('long-domain-for-responsive-preview.example.com')
        shot(page,f'apply-{width}.png')
        if width==320:
            page.get_by_role('button',name='展开导航',exact=True).click()
            expect(page.locator('.cf-sidebar')).to_be_visible()
            shot(page,'navigation-320.png')
        goto(page,'certificates')
        expect(page.get_by_role('heading',name='为第一个域名申请证书',exact=True)).to_be_visible()
        shot(page,f'empty-{width}.png')
        for route in ['dns/credentials','dns/delegations','guide','terms','privacy','admin']:
            goto(page,route);no_overflow(page)
        # A private detail URL and its filtered jobs must both reject another account.
        foreign=page.request.get(origin+'/api/certificates').json()
        assert foreign==[]
        goto(page,'certificates/not-owned/dns')
        expect(page.get_by_role('heading',name='无法查看这张证书',exact=True)).to_be_visible()
        no_overflow(page)
        if width < 680:page.get_by_role('button',name='展开导航',exact=True).click()
        page.get_by_role('button',name='退出登录',exact=True).click()
        expect(page.get_by_role('heading',level=1)).to_have_text('免费申请 SSL 证书')
        expect(page.get_by_role('dialog')).to_have_count(0)
        assert not errors,errors
        context.close();results.append({'width':width,'emptyStates':True,'homeDomainSurvivesLogin':True,'allPagesFit':True,'passed':True})
    return results

with sync_playwright() as playwright:
    options={'headless':True,'args':['--no-sandbox']}
    if os.environ.get('FREESSL_CHROMIUM'):options['executable_path']=os.environ['FREESSL_CHROMIUM']
    else:options['channel']='chromium'
    browser=playwright.chromium.launch(**options)
    results=[run_api(browser,1440,'admin@example.com'),run_api(browser,390,'mobile@example.com'),run_dns(browser,1440,'manual_dns'),run_dns(browser,390,'manual_dns'),run_dns(browser,1440,'cname'),run_dns(browser,390,'cname'),*run_layouts(browser)]
    browser.close()
    (output/'report.json').write_text(json.dumps(results,ensure_ascii=False,indent=2)+'\n')
    print(json.dumps(results,ensure_ascii=False))
