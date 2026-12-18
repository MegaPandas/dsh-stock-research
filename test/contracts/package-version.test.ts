import { SemVer, satisfies, subset } from "semver";
import { expect, it } from "vitest";
import manifest from "../../package.json" with { type: "json" };

it("uses a three-part plugin version without a release suffix", () => {
  const { major, minor, patch } = new SemVer(manifest.version);
  expect(manifest.version).toBe(`${major}.${minor}.${patch}`);
});

it("targets the matching DSH series and supports the pinned SDK", () => {
  const { major, minor } = new SemVer(manifest.version);
  const series = `>=${major}.${minor}.0-0 <${major}.${minor + 1}.0`;
  const options = { includePrerelease: true };
  const sdk = manifest.devDependencies["@deepseek-ai/dsh-agent"];
  expect(subset(manifest.engines.dsh, series, options)).toBe(true);
  expect(satisfies(sdk, manifest.engines.dsh, options)).toBe(true);
  for (const [name, range] of Object.entries(manifest.peerDependencies)) {
    if (name.startsWith("@deepseek-ai/dsh-")) {
      expect(range, name).toBe(manifest.engines.dsh);
    }
  }
});
