"""Opt-in browser acceptance against the Go test fixture, never a public host.

Start TestBrowserFixture first; requires Python playwright and its Chromium.
"""

import json
import os
import re
from pathlib import Path
from urllib.parse import urlparse
from zipfile import ZipFile

from playwright.sync_api import expect, sync_playwright


origin = os.environ.get("FREESSL_BROWSER_ORIGIN", "http://127.0.0.1:18090")
assert urlparse(origin).hostname == "127.0.0.1", "fixture must stay on loopback"
output = Path(os.environ.get("FREESSL_BROWSER_OUTPUT", "../../outputs/freessl-browser")).resolve()
output.mkdir(parents=True, exist_ok=True)


def no_overflow(page):
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth"), "horizontal overflow"


def run(browser, width, email):
    context = browser.new_context(viewport={"width": width, "height": 950}, accept_downloads=True)
    page = context.new_page()
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.on("console", lambda msg: errors.append(msg.text) if msg.type == "error" and "401" not in msg.text else None)
    page.goto(origin)
    expect(page.get_by_role("heading", level=1)).to_contain_text("为每一个想法")
    no_overflow(page)
    page.screenshot(path=str(output / f"home-{width}.png"), full_page=True)
    page.get_by_role("button", name="登录 / 注册").click()
    dialog = page.get_by_role("dialog")
    dialog.get_by_label("邮箱地址").fill(email)
    dialog.get_by_role("button", name="发送验证码", exact=True).click()
    expect(dialog.get_by_label("8 位验证码")).to_be_visible()
    mailbox = context.request.get(f"{origin}/_fixture/mailbox", params={"email": email}).json()
    assert re.fullmatch(r"[0-9]{8}", mailbox["code"])
    dialog.get_by_label("8 位验证码").fill(mailbox["code"])
    dialog.get_by_role("button", name="验证并登录").click()
    expect(dialog).not_to_be_visible()
    page.locator("nav").get_by_role("button", name="证书管理").click()
    sidebar = page.locator(".sidebar")
    sidebar.get_by_role("button", name="DNS 授权", exact=True).click()

    platforms = [("dnspod", "example.com"), ("alidns", "example.org"), ("cloudflare", "example.net")]
    if width < 500:
        platforms = [("cloudflare", "example.com")]
    for index, (provider, zone) in enumerate(platforms):
        page.get_by_role("button", name="添加授权", exact=True).click()
        dialog = page.get_by_role("dialog")
        dialog.get_by_label("授权名称").fill(f"DNS {index + 1}")
        dialog.get_by_label("DNS 平台").select_option(provider)
        dialog.get_by_label("DNS 区域域名").fill(zone)
        for field in dialog.locator("input[type=password]").all():
            field.fill("browser-test-private-secret")
        dialog.get_by_role("button", name="加密保存授权").click()
        expect(dialog).not_to_be_visible()
    assert "browser-test-private-secret" not in page.locator("body").inner_text()
    page.locator(".credential-card").first.get_by_role("button", name="测试授权").click()
    expect(page.locator(".credential-card").first.get_by_text("已验证", exact=True)).to_be_visible(timeout=20000)
    no_overflow(page)
    page.screenshot(path=str(output / f"credentials-{width}.png"), full_page=True)
    sidebar.get_by_role("button", name="申请证书", exact=True).click()
    name = f"浏览器验收 {width}"
    page.get_by_label("证书名称").fill(name)
    domains = [item for _, zone in platforms for item in (zone, "*." + zone)]
    page.get_by_label("需要保护的域名").fill("\n".join(domains))
    page.get_by_label("密钥类型").select_option("ec256" if width < 500 else "rsa2048")
    page.get_by_role("checkbox").last.check()
    no_overflow(page)
    page.screenshot(path=str(output / f"apply-{width}.png"), full_page=True)
    submissions = []
    def truncate_first_response(route):
        if route.request.method != "POST":
            route.continue_()
            return
        submissions.append(route.request.headers.get("idempotency-key"))
        if len(submissions) == 1:
            response = route.fetch()
            assert response.status == 202
            # The server accepted the order, but its response was interrupted.
            route.fulfill(status=202, content_type="application/json", body="{")
        else:
            assert submissions[0] and submissions[-1] == submissions[0], "retry created a new request key"
            route.continue_()
    if width == 1440:
        page.route(origin + "/api/certificates", truncate_first_response)
    page.get_by_role("button", name="提交并自动签发").click()
    if width == 1440:
        expect(page.get_by_role("status")).to_contain_text("JSON")
        expect(page.get_by_role("button", name="提交并自动签发")).to_be_enabled()
        page.get_by_role("button", name="提交并自动签发").click()
    row = page.locator(".certificate-row").filter(has_text=name)
    expect(row.get_by_text("已签发", exact=True)).to_be_visible(timeout=20000)
    if width == 1440:
        page.unroute(origin + "/api/certificates", truncate_first_response)
        assert len(submissions) == 2
        assert len(context.request.get(origin + "/api/certificates").json()) == 1, "retry duplicated certificate"
    no_overflow(page)
    page.screenshot(path=str(output / f"certificates-{width}.png"), full_page=True)
    row.click()
    dialog = page.get_by_role("dialog")
    expect(dialog.get_by_text("自动续期不会替换你服务器上的证书。", exact=False)).to_be_visible()
    dialog.get_by_role("checkbox").uncheck()
    expect(dialog.get_by_role("checkbox")).not_to_be_checked()
    with page.expect_download() as download:
        dialog.get_by_role("button", name="下载 ZIP").click()
    target = output / f"bundle-{width}.zip"
    download.value.save_as(target)
    with ZipFile(target) as bundle:
        assert sorted(bundle.namelist()) == ["cert.pem", "chain.pem", "fullchain.pem", "privkey.pem"]
        assert b"PRIVATE KEY" in bundle.read("privkey.pem")
    no_overflow(page)
    page.screenshot(path=str(output / f"download-{width}.png"), full_page=True)
    page.keyboard.press("Escape")
    expect(dialog).not_to_be_visible()
    if email == "admin@example.com":
        sidebar.get_by_role("button", name="运维管理", exact=True).click()
        expect(page.get_by_role("heading", name="运维管理", exact=True)).to_be_visible()
        expect(page.get_by_text("certificate_download", exact=True)).to_be_visible()
        no_overflow(page)
        page.screenshot(path=str(output / "admin.png"), full_page=True)
    page.locator("nav").get_by_role("button", name="使用指南").click()
    expect(page.get_by_role("heading", name="3. 下载并安装")).to_be_visible()
    no_overflow(page)
    page.locator("footer").get_by_role("button", name="服务条款", exact=True).click()
    expect(page.get_by_text("服务提供者：CloudFn test operator", exact=True)).to_be_visible()
    page.get_by_role("button", name="退出登录").click()
    expect(page.get_by_role("button", name="登录 / 注册")).to_be_visible()
    assert not errors, errors
    context.close()
    return {"width": width, "domains": len(domains), "consoleErrors": errors, "passed": True}


def run_manual(browser, width):
    context = browser.new_context(viewport={"width": width, "height": 950}, accept_downloads=True,
                                  permissions=["clipboard-read", "clipboard-write"])
    page = context.new_page()
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    email = f"manual-{width}@example.com"
    page.goto(origin)
    page.get_by_role("button", name="手动 DNS 验证", exact=True).click()
    dialog = page.get_by_role("dialog")
    dialog.get_by_label("邮箱地址").fill(email)
    dialog.get_by_role("button", name="发送验证码", exact=True).click()
    expect(dialog.get_by_label("8 位验证码")).to_be_visible()
    code = context.request.get(origin + "/_fixture/mailbox", params={"email": email}).json()["code"]
    dialog.get_by_label("8 位验证码").fill(code)
    dialog.get_by_role("button", name="验证并登录").click()
    expect(dialog).not_to_be_visible()
    page.locator("nav").get_by_role("button", name="证书管理").click()
    page.locator(".sidebar").get_by_role("button", name="申请证书", exact=True).click()
    assert context.request.get(origin + "/api/dns-credentials").json() == []
    expect(page.get_by_role("combobox", name="验证方式", exact=True)).to_have_value("manual_dns")
    name = f"手动 DNS 验收 {width}"
    page.get_by_label("证书名称").fill(name)
    page.get_by_label("需要保护的域名").fill("example.com\n*.example.com")
    page.get_by_role("checkbox").last.check()
    no_overflow(page)
    page.screenshot(path=str(output / f"manual-apply-{width}.png"), full_page=True)
    page.get_by_role("button", name="获取 TXT 验证记录").click()
    dialog = page.get_by_role("dialog")
    expect(dialog.get_by_role("heading", name="手动 DNS 验证", exact=True)).to_be_visible()
    expect(dialog.locator(".manual-txt-record").first).to_be_visible(timeout=20000)
    cert = context.request.get(origin + "/api/certificates").json()[0]
    assert cert["validationMethod"] == "manual_dns" and cert["autoRenew"] is False
    data = context.request.get(origin + f"/api/certificates/{cert['id']}/dns-challenges").json()
    dialog.get_by_role("button", name="复制记录值 1", exact=True).click()
    assert page.evaluate("navigator.clipboard.readText()") == data["records"][0]["value"]
    # Refresh and reopen the request: stored records must remain unchanged.
    page.reload()
    page.locator("nav").get_by_role("button", name="证书管理").click()
    row = page.locator(".certificate-row").filter(has_text=name)
    expect(row.get_by_text("等待 DNS 配置", exact=True)).to_be_visible(timeout=20000)
    row.click()
    dialog = page.get_by_role("dialog")
    expect(dialog.locator(".manual-txt-record").first).to_be_visible()
    before = context.request.get(origin + f"/api/certificates/{cert['id']}/dns-challenges").json()
    assert before["records"] == data["records"]
    dialog.get_by_role("button", name="检查 TXT 并继续签发").click()
    expect(dialog.get_by_text("尚未解析到全部 TXT", exact=False)).to_be_visible(timeout=20000)
    expect(dialog.get_by_role("button", name="检查 TXT 并继续签发")).to_be_enabled(timeout=20000)
    added = context.request.post(origin + "/_fixture/dns-records", data=data["records"])
    assert added.ok
    no_overflow(page)
    page.screenshot(path=str(output / f"manual-records-{width}.png"), full_page=True)
    dialog.get_by_role("button", name="检查 TXT 并继续签发").click()
    expect(dialog.get_by_text("已签发", exact=True)).to_be_visible(timeout=20000)
    expect(dialog.get_by_text("签发已完成，可删除下列本次添加的 TXT", exact=False)).to_be_visible(timeout=20000)
    expect(dialog.get_by_text("此证书需要手动续期", exact=False)).to_be_visible()
    with page.expect_download() as download:
        dialog.get_by_role("button", name="下载 ZIP").click()
    target = output / f"manual-bundle-{width}.zip"
    download.value.save_as(target)
    with ZipFile(target) as bundle:
        assert b"PRIVATE KEY" in bundle.read("privkey.pem")
    no_overflow(page)
    page.screenshot(path=str(output / f"manual-issued-{width}.png"), full_page=True)
    assert not errors, errors
    context.close()
    return {"width": width, "flow": "manual-dns-without-api-credentials", "recordsPersisted": True,
            "missingTXTWaits": True, "copyAndDownload": True, "passed": True}


def run_cname(browser, width):
    context = browser.new_context(viewport={"width": width, "height": 950}, accept_downloads=True,
                                  permissions=["clipboard-read", "clipboard-write"])
    page = context.new_page()
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    email = f"cname-{width}@example.com"
    page.goto(origin)
    page.get_by_role("button", name="CNAME 委托 · 免密钥自动续期", exact=True).click()
    dialog = page.get_by_role("dialog")
    dialog.get_by_label("邮箱地址").fill(email)
    dialog.get_by_role("button", name="发送验证码", exact=True).click()
    expect(dialog.get_by_label("8 位验证码")).to_be_visible()
    code = context.request.get(origin + "/_fixture/mailbox", params={"email": email}).json()["code"]
    dialog.get_by_label("8 位验证码").fill(code)
    dialog.get_by_role("button", name="验证并登录").click()
    expect(dialog).not_to_be_visible()
    expect(page.get_by_role("combobox", name="验证方式", exact=True)).to_have_value("cname")
    assert context.request.get(origin + "/api/dns-credentials").json() == []
    name = f"CNAME 验收 {width}"
    page.get_by_label("证书名称").fill(name)
    page.get_by_label("需要保护的域名").fill("example.com\n*.example.com")
    page.get_by_role("checkbox").last.check()
    page.get_by_role("button", name="获取 CNAME 委托记录").click()
    dialog = page.get_by_role("dialog")
    expect(dialog.get_by_role("heading", name="CNAME 委托验证", exact=True)).to_be_visible()
    expect(dialog.get_by_role("button", name="检查 CNAME 并继续签发")).to_be_visible(timeout=20000)
    cert = context.request.get(origin + "/api/certificates").json()[0]
    assert cert["validationMethod"] == "cname" and cert["autoRenew"] is True
    assert not cert["bindings"] and len(cert["delegations"]) == 1
    entries = cert["delegations"]
    dialog.get_by_role("button", name="复制 CNAME 目标 1", exact=True).click()
    assert page.evaluate("navigator.clipboard.readText()") == entries[0]["target"].rstrip(".")
    dialog.get_by_role("button", name="检查 CNAME 并继续签发").click()
    expect(dialog.get_by_text("未检测到本账户指定的 CNAME", exact=False).first).to_be_visible(timeout=20000)
    no_overflow(page)
    page.screenshot(path=str(output / f"cname-records-{width}.png"), full_page=True)
    page.reload()
    page.locator("nav").get_by_role("button", name="证书管理").click()
    page.locator(".certificate-row").filter(has_text=name).click()
    dialog = page.get_by_role("dialog")
    cert2 = context.request.get(origin + f"/api/certificates/{cert['id']}").json()
    assert cert2["delegations"][0]["target"] == entries[0]["target"]
    assert context.request.post(origin + "/_fixture/cname-records", data=entries).ok
    dialog.get_by_role("button", name="检查 CNAME 并继续签发").click()
    expect(dialog.get_by_text("已签发", exact=True)).to_be_visible(timeout=20000)
    expect(dialog.get_by_role("checkbox")).to_be_checked()
    with page.expect_download() as download:
        dialog.get_by_role("button", name="下载 ZIP").click()
    target = output / f"cname-bundle-{width}.zip"
    download.value.save_as(target)
    with ZipFile(target) as bundle:
        assert b"PRIVATE KEY" in bundle.read("privkey.pem")
    dialog.get_by_role("button", name="重新签发", exact=True).click()
    expect(dialog.locator(".version")).to_have_count(2, timeout=20000)
    no_overflow(page)
    page.screenshot(path=str(output / f"cname-issued-{width}.png"), full_page=True)
    page.keyboard.press("Escape")
    page.locator(".sidebar").get_by_role("button", name="CNAME 委托", exact=True).click()
    expect(page.get_by_role("heading", name="CNAME 委托", exact=True)).to_be_visible()
    expect(page.locator(".cname-record")).to_have_count(1)
    page.get_by_role("button", name="测试委托", exact=True).click()
    expect(page.get_by_text("已验证", exact=True)).to_be_visible(timeout=20000)
    page.once("dialog", lambda d: d.accept())
    page.get_by_role("button", name="撤销委托", exact=True).click()
    expect(page.get_by_text("已停用", exact=True)).to_be_visible(timeout=20000)
    cert3 = context.request.get(origin + f"/api/certificates/{cert['id']}").json()
    assert cert3["autoRenew"] is False and cert3["delegations"][0]["disabled"] is True
    no_overflow(page)
    page.screenshot(path=str(output / f"cname-revoked-{width}.png"), full_page=True)
    assert not errors, errors
    context.close()
    return {"width": width, "flow": "cname-without-user-api-credentials", "recordsPersisted": True,
            "unchangedCNAMEReissue": True, "revokeStopsRenewal": True, "copyAndDownload": True, "passed": True}


with sync_playwright() as playwright:
    options = {"headless": True, "args": ["--no-sandbox"]}
    if os.environ.get("FREESSL_CHROMIUM"):
        options["executable_path"] = os.environ["FREESSL_CHROMIUM"]
    else:
        # Use full Chromium's headless mode, matching the CI browser install.
        options["channel"] = "chromium"
    browser = playwright.chromium.launch(**options)
    results = [run(browser, 1440, "admin@example.com"), run(browser, 390, "mobile@example.com"),
               run_manual(browser, 1440), run_manual(browser, 390), run_cname(browser, 1440), run_cname(browser, 390)]
    browser.close()
    (output / "report.json").write_text(json.dumps(results, ensure_ascii=False, indent=2))
    print(json.dumps(results, ensure_ascii=False))
