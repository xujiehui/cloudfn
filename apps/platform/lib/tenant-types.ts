/** Public workspace DTOs are shared; authentication/authorization contexts stay local. */
export * from "@cloudfn/contracts/tenancy";
import type { UserPrincipal, TenantEnvironment, TenantKeyScope, TenantRole, TenantPermissions } from "@cloudfn/contracts/tenancy";

/** Values in TrustedIdentity come exclusively from a verified server identity adapter. */
export interface TrustedIdentity {
  issuer: string;
  subject: string;
  displayName?: string;
  email?: string | null;
  emailVerified?: boolean;
  /** Compatibility mapping supplied only by the Sites/self-host bootstrap adapter. */
  legacyScopeId?: string;
}

export interface ApiKeyPrincipal {
  kind: "api_key";
  keyId: string;
  serviceAccountId: string;
  tenantId: string;
  functionIds: string[];
  environments: TenantEnvironment[];
  scopes: TenantKeyScope[];
}

export type TenantPrincipal = UserPrincipal | ApiKeyPrincipal;

export interface TenantContext {
  tenantId: string;
  tenantSlug: string;
  storageScopeId: string;
  actorId: string;
  actorType: "user" | "service_account";
  keyId?: string;
  role: TenantRole | null;
  permissions: TenantPermissions;
  principal: TenantPrincipal;
}

