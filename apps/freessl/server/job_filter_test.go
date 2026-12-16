package main

import (
	"encoding/json"
	"net/http"
	"net/url"
	"testing"
)

func TestCertificateJobFilterOwnershipAndCompatibility(t *testing.T) {
	a, mail, _, _ := testApp(t)
	_, owner := loginUser(t, a, mail, "job-owner@example.com")
	_, other := loginUser(t, a, mail, "job-other@example.com")
	credential := addCredential(t, a, owner, "cloudflare", "example.com")
	otherCredential := addCredential(t, a, other, "cloudflare", "example.org")
	first, firstJob := applyCertificate(t, a, owner, []Binding{{Domain: "one.example.com", CredentialID: credential}}, "job-filter-one")
	_, secondJob := applyCertificate(t, a, owner, []Binding{{Domain: "two.example.com", CredentialID: credential}}, "job-filter-two")
	foreign, _ := applyCertificate(t, a, other, []Binding{{Domain: "other.example.org", CredentialID: otherCredential}}, "job-filter-other")
	validation := request(a, "POST", "/api/dns-credentials/"+credential+"/test", map[string]any{}, owner, "job-filter-validation")
	if validation.Code != http.StatusAccepted {
		t.Fatalf("validation task: %d", validation.Code)
	}
	getJobs := func(path string, cookie *http.Cookie, status int) []Job {
		t.Helper()
		response := request(a, "GET", path, nil, cookie, "")
		if response.Code != status {
			t.Fatalf("GET %s: got %d want %d: %s", path, response.Code, status, response.Body.String())
		}
		if status != http.StatusOK {
			return nil
		}
		var jobs []Job
		if err := json.Unmarshal(response.Body.Bytes(), &jobs); err != nil {
			t.Fatal(err)
		}
		return jobs
	}
	filtered := getJobs("/api/jobs?certificateId="+first, owner, http.StatusOK)
	if len(filtered) != 1 || filtered[0].ID != firstJob {
		t.Fatalf("certificate filter returned unrelated tasks: %+v", filtered)
	}
	all := getJobs("/api/jobs", owner, http.StatusOK)
	if len(all) != 3 {
		t.Fatalf("unfiltered compatibility: got %d jobs", len(all))
	}
	seen := map[string]bool{}
	for _, job := range all {
		seen[job.ID] = true
	}
	if !seen[firstJob] || !seen[secondJob] {
		t.Fatal("unfiltered jobs omitted an owned certificate")
	}
	getJobs("/api/jobs?certificateId="+first, other, http.StatusNotFound)
	getJobs("/api/jobs?certificateId="+foreign, owner, http.StatusNotFound)
	getJobs("/api/jobs?certificateId=missing", owner, http.StatusNotFound)
	getJobs("/api/jobs?certificateId="+url.QueryEscape("' OR 1=1 --"), owner, http.StatusNotFound)
	getJobs("/api/jobs?certificateId="+first, nil, http.StatusUnauthorized)
	if _, err := a.db.Exec("DELETE FROM jobs WHERE id=?", firstJob); err != nil {
		t.Fatal(err)
	}
	if jobs := getJobs("/api/jobs?certificateId="+first, owner, http.StatusOK); len(jobs) != 0 {
		t.Fatal("empty filtered list fell back to unrelated jobs")
	}
}
