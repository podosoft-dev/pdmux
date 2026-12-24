import { ApiError } from "@podosoft/podokit-api-client";
import { describe, expect, it } from "vitest";
import en from "../src/lib/i18n/catalogs/app/en.json";
import ko from "../src/lib/i18n/catalogs/app/ko.json";
import { hostErrorMessage } from "../src/lib/hosts/host-error-words";

describe("[TC-PDEXTERNAL-013] a refused exposure name on the host page", () => {
  it.each([["en", en], ["ko", ko]] as const)("has its own sentence in %s", (_locale, catalog) => {
    const said = hostErrorMessage(new ApiError("EXPOSURE_HOSTNAME_TAKEN", "x", 409), catalog as never);
    expect(said).toBe(catalog.dash.cloudflare.error.hostnameTaken);
    expect(said).not.toBe(catalog.dash.error.generic);
  });
});
