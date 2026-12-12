import { describe, expect, it } from "vitest";
import { roleLabel } from "./roles";

const words = { roleAdmin: "관리자", roleUser: "사용자", roleModerator: "중재자" };

describe("roleLabel", () => {
  it("names the built-in roles in the reader's language", () => {
    expect(roleLabel("admin", words)).toBe("관리자");
    expect(roleLabel("user", words)).toBe("사용자");
    expect(roleLabel("moderator", words)).toBe("중재자");
  });

  it("shows a custom role's key", () => {
    expect(roleLabel("billing-manager", words)).toBe("billing-manager");
  });
});
