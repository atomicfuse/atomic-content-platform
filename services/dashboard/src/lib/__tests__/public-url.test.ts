import { afterEach, describe, expect, it, vi } from "vitest";
import { publicBaseUrl } from "../public-url";
import { oauthBase } from "../mcp/oauth";

describe("publicBaseUrl", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("prefers AUTH_URL over NEXTAUTH_URL", () => {
    vi.stubEnv("AUTH_URL", "https://dash.example.com");
    vi.stubEnv("NEXTAUTH_URL", "https://old.example.com");
    expect(publicBaseUrl()).toBe("https://dash.example.com");
  });

  it("falls back to NEXTAUTH_URL", () => {
    vi.stubEnv("AUTH_URL", "");
    vi.stubEnv("NEXTAUTH_URL", "https://dash.example.com/");
    expect(publicBaseUrl()).toBe("https://dash.example.com");
  });

  it("drops trailing slashes and next-auth's /api/auth path", () => {
    vi.stubEnv("AUTH_URL", "https://dash.example.com/api/auth/");
    expect(publicBaseUrl()).toBe("https://dash.example.com");
    vi.stubEnv("AUTH_URL", "http://localhost:3001//");
    expect(publicBaseUrl()).toBe("http://localhost:3001");
  });

  it("is empty when neither is set", () => {
    vi.stubEnv("AUTH_URL", "");
    vi.stubEnv("NEXTAUTH_URL", "");
    expect(publicBaseUrl()).toBe("");
  });

  it("is what the MCP OAuth issuer uses", () => {
    vi.stubEnv("AUTH_URL", "https://dash.example.com/api/auth");
    expect(oauthBase()).toBe(publicBaseUrl());
    vi.stubEnv("AUTH_URL", "");
    vi.stubEnv("NEXTAUTH_URL", "");
    expect(oauthBase()).toBe("");
  });
});
