import { describe, expect, it } from "vitest";
import { pathForLog } from "../src/log-path.js";

describe("[TC-PDMCP-566] what a request log writes of an address", () => {
  it.each([
    ["/workflows/hooks/pdmxw_Ab-1_z", "/workflows/hooks/[hidden]"],
    ["/api/workflows/hooks/pdmxw_Ab-1_z/", "/api/workflows/hooks/[hidden]/"],
    ["/notify/actions/abc123?locale=ko", "/notify/actions/[hidden]?locale=ko"],
    ["/notify/a/abc123/__data.json", "/notify/a/[hidden]/__data.json"],
    ["/api/auth/reset-password/abc123?callbackURL=%2F", "/api/auth/reset-password/[hidden]?callbackURL=%2F"],
    ["/accept-invitation/gAATUrUPzf", "/accept-invitation/[hidden]"],
    ["/reset-password?token=abc.def", "/reset-password?token=[hidden]"],
    ["/api/auth/magic-link/verify?token=abc&callbackURL=%2F", "/api/auth/magic-link/verify?token=[hidden]&callbackURL=%2F"],
    ["/api/auth/callback/github?code=4%2F0Ab&state=xyz", "/api/auth/callback/github?code=[hidden]&state=[hidden]"],
    ["/api/storage/a?expires=1&signature=ff00", "/api/storage/a?expires=1&signature=[hidden]"],
    ["/mobile/connect?state=s1&code_challenge=c1", "/mobile/connect?state=[hidden]&code_challenge=[hidden]"],
    ["/login?redirect=%2Fnotify%2Fa%2Fabc123", "/login?redirect=%2Fnotify%2Fa%2F[hidden]"],
    ["/login?redirect=%2Freset-password%3Ftoken%3Dabc%26x%3D1", "/login?redirect=%2Freset-password%3Ftoken%3D[hidden]%26x%3D1"],
    ["202 POST /api/workflows/hooks/abc123\u001b[2m\u001b[22m", "202 POST /api/workflows/hooks/[hidden]\u001b[2m\u001b[22m"],
    ["200 GET /reset-password\u001b[2m?token=abc\u001b[22m", "200 GET /reset-password\u001b[2m?token=[hidden]\u001b[22m"],
  ])("hides the secret of %s", (written, logged) => {
    expect(pathForLog(written)).toBe(logged);
  });

  it.each([
    "/workflows/05d55ab5-4321-421b-a3f4-d174494ff74c/webhook",
    "/api/auth/organization/accept-invitation",
    "/api/auth/reset-password",
    "/api/hosts/0b9d4ded/metrics?window=3600",
    "/settings?tab=fleet&keyword=x",
  ])("leaves %s alone", (path) => {
    expect(pathForLog(path)).toBe(path);
  });
});
