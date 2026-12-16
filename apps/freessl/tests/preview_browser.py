"""Keyboard, seeded states and admin acceptance in the local preview."""
import json
import os
import time
from pathlib import Path
from urllib.parse import urlparse
from playwright.sync_api import expect, sync_playwright

origin = os.environ.get('FREESSL_BROWSER_ORIGIN', 'http://127.0.0.1:18090')
assert urlparse(origin).hostname == '127.0.0.1'
output = Path(os.environ.get('FREESSL_BROWSER_OUTPUT', '../../outputs/freessl-browser')).resolve()
output.mkdir(parents=True, exist_ok=True)

def wait_certificate(context, id, status):
    deadline = time.monotonic()+20
    while time.monotonic() < deadline:
        cert = context.request.get(origin+'/api/certificates/'+id).json()
        if cert['status'] == status:
            return cert
        time.sleep(.15)
    raise AssertionError('certificate did not reach '+status)

with sync_playwright() as p:
    options = {'headless': True, 'args': ['--no-sandbox']}
    if os.environ.get('FREESSL_CHROMIUM'):
        options['executable_path'] = os.environ['FREESSL_CHROMIUM']
    else:
        options['channel'] = 'chromium'
    browser = p.chromium.launch(**options)
    context = browser.new_context(viewport={'width': 1440, 'height': 1000}, accept_downloads=True)
    page = context.new_page()
    errors, cases = [], []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.goto(origin+'/_fixture/preview')
    expect(page.get_by_role('heading', name='CloudFn FreeSSL 交互预览', exact=True)).to_be_visible()
    page.get_by_role('button', name='进入演示工作台', exact=True).click()
    expect(page.locator('.certificate-row')).to_have_count(3)
    certs = context.request.get(origin+'/api/certificates').json()
    assert sorted(c['status'] for c in certs) == ['failed', 'issued', 'waiting_dns']
    issued = next(c for c in certs if c['status'] == 'issued')
    waiting = next(c for c in certs if c['status'] == 'waiting_dns')
    failed = next(c for c in certs if c['status'] == 'failed')
    domain = 'very-long-subdomain-for-responsive-record-preview.example.com'
    created = context.request.post(origin+'/api/certificates', headers={'Origin': origin, 'Idempotency-Key': 'preview-layout-long-domain'}, data={'name': '长域名与解析记录布局验收', 'validationMethod': 'cname', 'keyType': 'rsa2048', 'autoRenew': True, 'bindings': [{'domain': domain}]})
    assert created.status == 202, created.text()
    long_id = created.json()['id']
    wait_certificate(context, long_id, 'waiting_dns')
    for width in [1440, 768, 390, 320]:
        page.set_viewport_size({'width': width, 'height': 1000})
        for route, label in [('certificates', 'certificates'), ('certificates/'+issued['id']+'/overview', 'issued'), ('certificates/'+waiting['id']+'/dns', 'waiting'), ('certificates/'+failed['id']+'/tasks', 'failed'), ('certificates/'+long_id+'/dns', 'long-domain')]:
            page.goto(origin+'/#/'+route)
            expect(page.locator('.cf-loading')).to_have_count(0, timeout=20000)
            if label != 'certificates':
                expect(page.locator('.cf-detail-heading')).to_be_visible()
            if label == 'waiting':
                expect(page.locator('section[aria-label="证书详情"] > .cf-spacing > .cf-note').first).to_have_class('cf-note warning')
            assert page.evaluate('document.documentElement.scrollWidth<=innerWidth'), (width, label, 'overflow')
            cases.append({'width': width, 'state': label, 'noOverflow': True})
            if width in [1440, 390]:
                page.screenshot(path=str(output/f'preview-{label}-{width}.png'), full_page=True)
    page.set_viewport_size({'width': 1440, 'height': 1000})
    page.goto(origin+'/#/certificates')
    with page.expect_download() as file:
        page.get_by_role('button', name='下载主站与通配符', exact=True).click()
    file.value.save_as(output/'preview-list-bundle.zip')
    page.goto(origin+'/#/certificates/'+issued['id']+'/overview')
    reissue = page.get_by_role('button', name='重新签发', exact=True)
    reissue.focus()
    page.keyboard.press('Enter')
    dialog = page.get_by_role('dialog')
    expect(dialog).to_be_visible()
    dialog.get_by_role('button', name='取消', exact=True).focus()
    for _ in range(6):
        page.keyboard.press('Tab')
        assert dialog.evaluate('(e)=>e.contains(document.activeElement)'), 'dialog focus escaped'
    page.keyboard.press('Escape')
    expect(dialog).not_to_be_visible()
    expect(reissue).to_be_focused()
    page.get_by_role('button', name='吊销所有版本', exact=True).click()
    dialog.get_by_role('button', name='取消', exact=True).click()
    assert not context.request.get(origin+'/api/certificates/'+issued['id']).json()['versions'][0]['revoked']
    viewer = browser.new_context()
    challenge = viewer.request.post(origin+'/api/auth/code', headers={'Origin': origin}, data={'email': 'viewer-preview@example.com'}).json()['challengeId']
    code = viewer.request.get(origin+'/_fixture/mailbox', params={'email': 'viewer-preview@example.com'}).json()['code']
    account = viewer.request.post(origin+'/api/auth/verify', headers={'Origin': origin}, data={'challengeId': challenge, 'code': code}).json()
    assert viewer.request.get(origin+'/api/jobs', params={'certificateId': issued['id']}).status == 404
    page.goto(origin+'/#/admin')
    expect(page.get_by_role('heading', name='运维管理', exact=True)).to_be_visible()
    row = page.locator('.cf-admin-row').filter(has_text=account['email'])
    row.get_by_role('button', name='停用账户', exact=True).click()
    dialog.get_by_role('button', name='取消', exact=True).click()
    assert not next(u for u in context.request.get(origin+'/api/admin/overview').json()['accounts'] if u['id'] == account['id'])['disabled']
    row.get_by_role('button', name='停用账户', exact=True).click()
    dialog.get_by_role('button', name='确认停用', exact=True).click()
    expect(row.get_by_role('button', name='恢复账户', exact=True)).to_be_visible(timeout=15000)
    assert viewer.request.get(origin+'/api/auth/me').status == 401
    row.get_by_role('button', name='恢复账户', exact=True).click()
    dialog.get_by_role('button', name='确认恢复', exact=True).click()
    expect(row.get_by_role('button', name='停用账户', exact=True)).to_be_visible(timeout=15000)
    page.get_by_role('button', name='重试任务', exact=True).click()
    wait_certificate(context, failed['id'], 'issued')
    expect(page.get_by_text('暂无失败任务。', exact=True)).to_be_visible(timeout=15000)
    page.goto(origin+'/#/dns/credentials')
    page.get_by_role('button', name='停用', exact=True).click()
    dialog.get_by_role('button', name='取消', exact=True).click()
    assert context.request.get(origin+'/api/dns-credentials').json()[0]['disabled'] is False
    page.get_by_role('button', name='停用', exact=True).click()
    dialog.get_by_role('button', name='确认停用', exact=True).click()
    expect(page.get_by_text('已停用', exact=True)).to_be_visible(timeout=15000)
    page.goto(origin+'/#/privacy')
    page.get_by_role('button', name='停用我的账户', exact=True).click()
    dialog.get_by_role('button', name='取消', exact=True).click()
    assert context.request.get(origin+'/api/auth/me').ok
    assert not errors, errors
    viewer.close()
    context.close()
    browser.close()
report = {'passed': True, 'layoutCases': cases, 'keyboardDialogFocusAndRestore': True, 'destructiveCancellation': True, 'adminDisableRestoreAndTaskRetry': True, 'DNSCredentialDisable': True, 'foreignCertificateJobsRejected': True, 'scriptErrors': errors}
(output/'preview-report.json').write_text(json.dumps(report, ensure_ascii=False, indent=2)+'\n')
print(json.dumps(report, ensure_ascii=False))
