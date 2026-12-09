import { beforeEach, describe, expect, it, vi } from "vitest";
import { isAllowedEmail, isSharedGuest, teamConfig, workspaceUserId } from "./team";

const env = { AB_TEAM_OWNER_EMAIL: "Owner@ab.test", AB_TEAM_EMAILS: "boss@ab.test, owner@ab.test" };

beforeEach(() => {
  delete (globalThis as { abTeamOwnerId?: unknown }).abTeamOwnerId;
});

describe("team config", () => {
  it("is off without env, so sign-in works as upstream", () => {
    expect(teamConfig({})).toBeNull();
    expect(isAllowedEmail("anyone@x.test", {})).toBe(true);
    expect(isSharedGuest("anyone@x.test", {})).toBe(false);
  });

  it("allows only the listed emails, case-insensitive, owner included", () => {
    expect(isAllowedEmail("BOSS@ab.test", env)).toBe(true);
    expect(isAllowedEmail("owner@ab.test", env)).toBe(true);
    expect(isAllowedEmail("intern@ab.test", env)).toBe(false);
    expect(isAllowedEmail(null, env)).toBe(false);
  });

  it("treats teammates, not the owner, as guests", () => {
    expect(isSharedGuest("boss@ab.test", env)).toBe(true);
    expect(isSharedGuest("owner@ab.test", env)).toBe(false);
    expect(isSharedGuest("intern@ab.test", env)).toBe(false);
  });
});

describe("company mode (owner only, no list)", () => {
  const company = { AB_TEAM_OWNER_EMAIL: "owner@ab.test" };

  it("lets anyone with the owner's domain in, as a teammate", () => {
    expect(isAllowedEmail("anyone@AB.test", company)).toBe(true);
    expect(isSharedGuest("anyone@ab.test", company)).toBe(true);
    expect(isSharedGuest("owner@ab.test", company)).toBe(false);
  });

  it("refuses other domains, also look-alikes", () => {
    expect(isAllowedEmail("x@gmail.com", company)).toBe(false);
    expect(isAllowedEmail("x@evil-ab.test", company)).toBe(false);
    expect(isAllowedEmail("x@ab.test.evil.com", company)).toBe(false);
    expect(isAllowedEmail("", company)).toBe(false);
  });
});

describe("extra company domains (AB_TEAM_DOMAINS)", () => {
  const multi = { AB_TEAM_OWNER_EMAIL: "owner@ab.test", AB_TEAM_DOMAINS: "AB-Contact.test, @other.test" };

  it("lets people from the extra domains in, as teammates", () => {
    expect(isAllowedEmail("agent@ab-contact.test", multi)).toBe(true);
    expect(isAllowedEmail("x@other.test", multi)).toBe(true);
    expect(isSharedGuest("agent@ab-contact.test", multi)).toBe(true);
    expect(isAllowedEmail("anyone@ab.test", multi)).toBe(true);
  });

  it("still refuses other domains and look-alikes", () => {
    expect(isAllowedEmail("x@gmail.com", multi)).toBe(false);
    expect(isAllowedEmail("x@evil-ab-contact.test", multi)).toBe(false);
    expect(isAllowedEmail("x@ab-contact.test.evil.com", multi)).toBe(false);
  });
});

describe("workspaceUserId", () => {
  const db = { user: { findUnique: vi.fn().mockResolvedValue({ id: "owner-id" }) } };

  it("gives a teammate the owner's id", async () => {
    expect(await workspaceUserId(db as never, "boss@ab.test", "boss-id", env)).toBe("owner-id");
    expect(db.user.findUnique).toHaveBeenCalledWith({ where: { email: "owner@ab.test" }, select: { id: true } });
  });

  it("keeps the owner's and outsiders' own ids", async () => {
    expect(await workspaceUserId(db as never, "owner@ab.test", "own", env)).toBe("own");
    expect(await workspaceUserId(db as never, "x@y.test", "own", {})).toBe("own");
  });

  it("falls back to the own id until the owner has signed in", async () => {
    const empty = { user: { findUnique: vi.fn().mockResolvedValue(null) } };
    expect(await workspaceUserId(empty as never, "boss@ab.test", "boss-id", env)).toBe("boss-id");
  });
});
