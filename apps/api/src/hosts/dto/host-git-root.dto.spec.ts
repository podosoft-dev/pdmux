import { describe, expect, it } from "bun:test";
import { plainToInstance } from "class-transformer";
import { validateSync } from "class-validator";
import { CreateHostGitRootDto, UpdateHostGitRootDto } from "./host-git-root.dto";

describe("[TC-PDAGENT-592] the path of a repository folder", () => {
  for (const Dto of [CreateHostGitRootDto, UpdateHostGitRootDto]) {
    const refused = (path: string): boolean => validateSync(plainToInstance(Dto, { path })).length > 0;
    it(`${Dto.name} takes an absolute path of any platform and refuses a relative one`, () => {
      expect(["/srv/work", " C:\\Users\\me\\work ", "\\\\nas\\work"].filter(refused)).toEqual([]);
      expect(["work", "C:work", "~/work", ""].filter((path) => !refused(path))).toEqual([]);
    });
  }
});
