import assert from "node:assert/strict";
import { test } from "node:test";
import { tenantApiPath } from "../app/tenant-client";

test("console API paths carry the selected immutable tenant ID for reads and management", () => {
  assert.equal(tenantApiPath("tenant_one"), "/api/tenants/tenant_one");
  assert.equal(tenantApiPath("tenant_one", "/functions/fn_one/storage/item?environment=test&key=theme"), "/api/tenants/tenant_one/functions/fn_one/storage/item?environment=test&key=theme");
  assert.equal(tenantApiPath("tenant_two", "/keys/key_one"), "/api/tenants/tenant_two/keys/key_one");
  assert.notEqual(tenantApiPath("tenant_one", "/functions"), tenantApiPath("tenant_two", "/functions"));
});

test("console API path construction cannot escape a tenant through IDs or suffixes", () => {
  for (const id of ["", "../tenant_two", "tenant_one/../../", "tenant%2ftwo", "https://outside.example", "tenant_one?x=1"]) assert.throws(() => tenantApiPath(id, "/functions"));
  for (const suffix of ["https://outside.example", "//outside.example", "/../tenant_two/functions", "/%2e%2e/tenant_two/functions", "/functions/%2fother", "/functions\\other", "/functions#other", "/functions/%"]) assert.throws(() => tenantApiPath("tenant_one", suffix));
});
