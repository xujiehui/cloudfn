export type TenantRole = "owner" | "admin" | "developer" | "viewer";
export type MemberRole = Exclude<TenantRole, "owner">;
export type TenantEnvironment = "test" | "production";
export type TenantKeyScope = "functions:invoke" | "files:upload" | "files:read";
export type TenantAction =
  | "functions:read" | "functions:write" | "functions:delete" | "functions:publish"
  | "functions:export" | "functions:test" | "functions:invoke"
  | "storage:read" | "storage:write" | "files:read" | "files:upload" | "files:write"
  | "logs:read" | "tenant:read" | "tenant:write" | "tenant:delete" | "tenant:transfer"
  | "members:read" | "members:write" | "keys:manage" | "audit:read";

export interface UserPrincipal {
  kind: "user";
  userId: string;
  displayName: string;
  email: string | null;
  emailVerified: boolean;
  personalTenantId: string;
}

export interface TenantPermissions {
  canReadFunctions: boolean;
  canEditFunctions: boolean;
  canPublish: boolean;
  canDebug: boolean;
  canInvokeProduction: boolean;
  canViewLogs: boolean;
  canManageMembers: boolean;
  canManageKeys: boolean;
  canManageWorkspace: boolean;
  canTransfer: boolean;
  canDelete: boolean;
  canReadTestData: boolean;
  canReadProductionData: boolean;
  canWriteTestData: boolean;
  canWriteProductionData: boolean;
  canViewAudit: boolean;
}

export interface TenantSummary {
  id: string;
  slug: string;
  name: string;
  status: "active" | "suspended";
  personal: boolean;
  role: TenantRole;
  revision: number;
  createdAt: string;
  updatedAt: string;
  permissions: TenantPermissions;
}

export interface TenantMember {
  userId: string;
  displayName: string;
  email: string | null;
  role: TenantRole;
  status: "active" | "suspended" | "removed";
  createdAt: string;
}

export interface TenantInvite {
  id: string;
  role: MemberRole;
  targetUserId: string | null;
  targetEmail: string | null;
  status: "pending" | "accepted" | "revoked" | "expired";
  expiresAt: string;
  createdAt: string;
}

export interface TenantKey {
  id: string;
  name: string;
  prefix: string;
  serviceAccountId: string;
  functionIds: string[];
  environments: TenantEnvironment[];
  scopes: TenantKeyScope[];
  expiresAt: string;
  revokedAt: string | null;
  createdAt: string;
}

export interface TenantAuditEvent {
  id: string;
  action: string;
  actorId: string;
  actorType: "user" | "service_account" | "system";
  resourceType: string;
  resourceId: string;
  details: Record<string, unknown>;
  createdAt: string;
}

export const TENANT_LIMITS = Object.freeze({
  ownedTenants: 10,
  members: 100,
  pendingInvites: 100,
  activeKeys: 100,
  functionsPerKey: 50,
  concurrentExecutions: 2,
  jsonKeys: 2000,
  jsonBytes: 10 * 1024 * 1024,
  fileCount: 1000,
  fileBytes: 1024 * 1024 * 1024,
});

export interface TenantUsage {
  functions: number;
  members: number;
  pendingInvites: number;
  activeKeys: number;
  executions: number;
  jsonKeys: number;
  jsonBytes: number;
  fileCount: number;
  fileBytes: number;
}
