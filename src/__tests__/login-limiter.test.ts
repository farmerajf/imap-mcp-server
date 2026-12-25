import { expect, it } from "vitest";
import { LoginLimiter } from "../login-limiter.js";

it.each([
  ["2001:db8:1:2::1", "2001:db8:1:2:ffff::9", true],
  ["2001:db8:1:2::1", "2001:db8:1:3::1", false],
  ["::ffff:192.0.2.1", "192.0.2.1", true],
  ["192.0.2.1", "192.0.2.2", false],
])("%s and %s share a limit: %s", (a, b, shared) => {
  const limiter = new LoginLimiter(() => 0);
  for (let i = 0; i < 5; i++) limiter.recordFailure(a);
  expect(limiter.isBlocked(b)).toBe(shared);
});

it("can count attempts per address with no global limit", () => {
  let clock = 0;
  const limiter = new LoginLimiter(() => clock, { perClient: { max: 2, windowMs: 1000 } });
  for (let i = 0; i < 100; i++) limiter.recordFailure(`192.0.2.${i}`);
  expect(limiter.isBlocked("198.51.100.1")).toBe(false);
  limiter.recordFailure("198.51.100.1");
  limiter.recordFailure("198.51.100.1");
  expect(limiter.isBlocked("198.51.100.1")).toBe(true);
  clock = 1000;
  expect(limiter.isBlocked("198.51.100.1")).toBe(false);
});
