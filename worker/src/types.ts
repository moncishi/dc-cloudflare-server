import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";

export type AuthOtpMode = "totp" | "local_otp" | "both" | "none";

export interface StaticClientConfig {
  client_id: string;
  client_secret?: string;
  client_secret_sha256?: string;
  client_name?: string;
  redirect_uris: string[];
  token_endpoint_auth_method?: "client_secret_basic" | "client_secret_post" | "none";
}

export interface Env {
  OAUTH_KV: KVNamespace;
  OAUTH_STORE?: DurableObjectNamespace;
  DEVICE_RELAY: DurableObjectNamespace;
  OAUTH_PROVIDER?: OAuthHelpers;

  // Secrets
  DEVICE_TOKEN: string;
  DEVICE_TOKENS_JSON?: string;
  ADMIN_PASSWORD_HASH: string;
  TOTP_SECRET?: string;
  STATIC_CLIENTS_JSON?: string;

  // Vars / Config
  AUTH_OTP_MODE?: string;
  PUBLIC_ORIGIN?: string;
}

export interface AuthProps {
  userId: string;
  clientId: string;
  scope: string[];
}

export interface DeviceHelloInfo {
  deviceId: string;
  bridgeVersion: string;
  serverInfo: {
    name: string;
    version: string;
  };
  capabilities: Record<string, unknown>;
  instructions?: string;
}

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: JsonRpcError;
}
