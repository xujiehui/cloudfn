package main

import (
	"encoding/json"
	"net/http"
	"testing"
)

// Preview routes are compiled exclusively into the opt-in test executable.
// They use an isolated temporary database, fake DNS, fake CA and memory mail.
func seedPreview(t *testing.T, a *App, mail *memoryMail, dns *fakeDNS) (User, *http.Cookie) {
	t.Helper()
	user, cookie := loginUser(t, a, mail, "admin@example.com")
	create := func(name, domain string) string {
		response := request(a, "POST", "/api/certificates", map[string]any{"name": name, "validationMethod": "cname", "keyType": "ec256", "autoRenew": true, "bindings": []Binding{{Domain: domain}}}, cookie, "preview-"+domain)
		if response.Code != http.StatusAccepted {
			t.Fatalf("preview create: %d %s", response.Code, response.Body.String())
		}
		return bodyMap(t, response)["id"].(string)
	}
	issued := create("主站与通配符", "example.com")
	if _, err := a.db.Exec("UPDATE certificates SET domains=? WHERE id=?", jsonText([]string{"example.com", "*.example.com"}), issued); err != nil {
		t.Fatal(err)
	}
	runNext(t, a)
	cert, err := a.certificate(user.ID, issued)
	if err != nil {
		t.Fatal(err)
	}
	setDelegationAliases(dns, cert.Delegations)
	response := request(a, "POST", "/api/certificates/"+issued+"/cname-delegations/check", map[string]any{}, cookie, "")
	if response.Code != http.StatusAccepted {
		t.Fatalf("preview DNS check: %d", response.Code)
	}
	runNext(t, a)
	create("应用服务", "app.example.com")
	runNext(t, a)
	credential := addCredential(t, a, cookie, "dnspod", "example.com")
	failed, failedJob := applyCertificate(t, a, cookie, []Binding{{Domain: "docs.example.com", CredentialID: credential}}, "preview-failed")
	message := "DNS 授权已失效，请更新凭据，并检查对应区域的查询、创建和删除记录权限。"
	if _, err := a.db.Exec("UPDATE certificates SET name='文档站点',status='failed',error=? WHERE id=?", message, failed); err != nil {
		t.Fatal(err)
	}
	if _, err := a.db.Exec("UPDATE jobs SET status='failed',stage='DNS 权限检查失败',error=?,finished_at=? WHERE id=?", message, stamp(a.now()), failedJob); err != nil {
		t.Fatal(err)
	}
	// Sample baseline data does not consume the preview visitor's daily orders.
	if _, err := a.db.Exec("DELETE FROM rate_events WHERE bucket=?", "user-orders:"+user.ID); err != nil {
		t.Fatal(err)
	}
	return user, cookie
}

func installPreviewRoutes(t *testing.T, a *App, mail *memoryMail, dns *fakeDNS, mux *http.ServeMux) {
	user, cookie := seedPreview(t, a, mail, dns)
	mux.HandleFunc("POST /_fixture/demo-login", func(w http.ResponseWriter, r *http.Request) {
		http.SetCookie(w, cookie)
		w.Header().Set("Cache-Control", "no-store")
		http.Redirect(w, r, "/#/certificates", http.StatusSeeOther)
	})
	mux.HandleFunc("POST /_fixture/demo-dns", func(w http.ResponseWriter, r *http.Request) {
		rows, err := a.db.Query("SELECT id FROM certificates WHERE user_id=?", user.ID)
		if err != nil {
			writeJSON(w, 503, map[string]string{"error": "preview unavailable"})
			return
		}
		var ids []string
		for rows.Next() {
			var id string
			if err = rows.Scan(&id); err != nil {
				break
			}
			ids = append(ids, id)
		}
		_ = rows.Close()
		for _, id := range ids {
			cert, err := a.certificate(user.ID, id)
			if err != nil {
				continue
			}
			setDelegationAliases(dns, cert.Delegations)
			if cert.ValidationMethod == "manual_dns" {
				response := request(a, "GET", "/api/certificates/"+id+"/dns-challenges", nil, cookie, "")
				var records struct {
					Records []ManualTXT `json:"records"`
				}
				if response.Code == 200 && json.Unmarshal(response.Body.Bytes(), &records) == nil {
					dns.mu.Lock()
					for _, record := range records.Records {
						dns.records[record.Name] = append(dns.records[record.Name], record.Value)
					}
					dns.mu.Unlock()
				}
			}
		}
		writeJSON(w, 200, map[string]bool{"configured": true})
	})
	mux.HandleFunc("GET /_fixture/preview", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		_, _ = w.Write([]byte(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>CloudFn FreeSSL 交互预览</title><style>body{font:16px/1.7 system-ui,sans-serif;background:#f7f8fc;color:#202338;margin:0;padding:32px}main{max-width:680px;margin:auto}h1{font-size:27px}p{color:#60667a}button,a{font:inherit}button{min-height:44px;padding:10px 18px;border:1px solid #d8dcea;border-radius:8px;background:#fff;color:#202338;cursor:pointer}.primary{background:#6254df;color:#fff;border-color:#6254df}section{margin:25px 0;padding:22px;background:#fff;border:1px solid #e3e6ee;border-radius:10px}label{display:block}input{font:inherit;padding:10px;border:1px solid #d8dcea;border-radius:6px;box-sizing:border-box;max-width:100%;width:100%;margin:8px 0}output{display:block;margin-top:10px;overflow-wrap:anywhere}a{color:#6254df}</style><main><h1>CloudFn FreeSSL 交互预览</h1><p>独立示例数据。DNS、签发机构和邮件均为测试实现，不会发送真实邮件或申请真实证书。</p><section><form method="post" action="/_fixture/demo-login"><button class="primary" type="submit">进入演示工作台</button> <a href="/">查看首页</a></form><p>工作台包含已签发、等待 DNS 和失败示例，可查看详情、下载示例文件和体验管理操作。</p></section><section><h2>模拟 DNS 配置</h2><p>在工作台创建 CNAME 或手动 TXT 申请后，先在此添加示例解析，再返回证书详情点击检查。</p><button id="dns" type="button">添加示例 DNS 记录</button><output id="dns-result" aria-live="polite"></output></section><section><h2>查看演示验证码</h2><p>需要登录或下载复验时，在产品页面发送验证码，然后在此读取。仅适用于此预览。</p><label>演示邮箱<input id="email" type="email" value="admin@example.com"></label><button id="code" type="button">读取验证码</button><output id="code-result" aria-live="polite"></output></section></main><script>document.getElementById('dns').onclick=async()=>{const r=await fetch('/_fixture/demo-dns',{method:'POST'});document.getElementById('dns-result').textContent=r.ok?'示例解析已添加，请返回详情检查。':'暂时无法配置，请重试。'};document.getElementById('code').onclick=async()=>{const r=await fetch('/_fixture/mailbox?email='+encodeURIComponent(document.getElementById('email').value));const d=await r.json();document.getElementById('code-result').textContent=d.code||'请先在产品页面发送验证码。'};</script></html>`))
	})
}

func TestPreviewBaselineIsIsolatedAndUsable(t *testing.T) {
	a, mail, dns, _ := testApp(t)
	configureTestDelegation(t, a, dns)
	user, cookie := seedPreview(t, a, mail, dns)
	response := request(a, "GET", "/api/certificates", nil, cookie, "")
	var certificates []Certificate
	if err := json.Unmarshal(response.Body.Bytes(), &certificates); err != nil {
		t.Fatal(err)
	}
	states := map[string]int{}
	for _, certificate := range certificates {
		states[certificate.Status]++
	}
	if len(certificates) != 3 || states["issued"] != 1 || states["waiting_dns"] != 1 || states["failed"] != 1 {
		t.Fatalf("invalid preview states: %+v", states)
	}
	var events, pendingRecords int
	if err := a.db.QueryRow("SELECT count(*) FROM rate_events WHERE bucket=?", "user-orders:"+user.ID).Scan(&events); err != nil {
		t.Fatal(err)
	}
	if err := a.db.QueryRow("SELECT count(*) FROM dns_journal WHERE cleaned=0").Scan(&pendingRecords); err != nil {
		t.Fatal(err)
	}
	if events != 0 || pendingRecords != 0 {
		t.Fatal("sample data consumed visitor quota or left TXT records")
	}
}
