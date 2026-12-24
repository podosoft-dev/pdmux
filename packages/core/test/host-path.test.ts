import { describe, expect, it } from "vitest";
import { ABSOLUTE_HOST_PATH } from "../src/host-path.js";

describe("[TC-PDAGENT-592] an absolute path on a host", () => {
  it("is taken from a root, a drive or a network share", () => {
    for (const path of ["/", "/srv/work", "C:\\", "d:\\my work", "C:/work", "\\\\nas\\work", "\\\\wsl.localhost\\Ubuntu\\home"]) {
      expect(ABSOLUTE_HOST_PATH.test(path), path).toBe(true);
    }
  });

  it("is refused when it depends on a current folder or a home", () => {
    for (const path of ["work", "./work", "~/work", "C:", "C:work", "\\work", "\\\\nas", "%USERPROFILE%\\work", " /srv"]) {
      expect(ABSOLUTE_HOST_PATH.test(path), path).toBe(false);
    }
  });
});
