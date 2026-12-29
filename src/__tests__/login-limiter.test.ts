import { expect, it } from "vitest";
import { LoginLimiter } from "../login-limiter.js";

it.each([
  ["2001:db8:1:2::1", "2001:db8:1:2:ffff::9", true],
  ["2001:db8:1:2::1", "2001:db8:1:3::1", false],
  ["::ffff:192.0.2.1", "192.0.2.1", true],
  ["192.0.2.1", "192.0.2.2", false],
])("%s and %s share a limit: %s", (a, b, shared) => {
  const limiter = new LoginLimiter(() => 0, { max: 5, windowMs: 1000 });
  for (let i = 0; i < 5; i++) limiter.recordFailure(a);
  expect(limiter.isBlocked(b)).toBe(shared);
});

it("counts attempts per address, with no limit across addresses", () => {
  let clock = 0;
  const limiter = new LoginLimiter(() => clock, { max: 2, windowMs: 1000 });
  for (let i = 0; i < 100; i++) limiter.recordFailure(`192.0.2.${i}`);
  expect(limiter.isBlocked("198.51.100.1")).toBe(false);
  limiter.recordFailure("198.51.100.1");
  limiter.recordFailure("198.51.100.1");
  expect(limiter.isBlocked("198.51.100.1")).toBe(true);
  clock = 1000;
  expect(limiter.isBlocked("198.51.100.1")).toBe(false);
});

it("stays fast and small when flooded from many addresses", () => {
  const limiter = new LoginLimiter(() => 0, { max: 1, windowMs: 1000 });
  const address = (i: number) => `2001:db8:${(i >> 16).toString(16)}:${(i & 0xffff).toString(16)}::1`;
  for (let i = 0; i < 100_000; i++) limiter.recordFailure(address(i));
  expect(limiter.isBlocked(address(99_999))).toBe(true);
  expect(limiter.isBlocked(address(0))).toBe(false);
});
