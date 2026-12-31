// Upstream: tools/auth/auth.go (toUsername) and the providers that construct
// AuthUser.Username from the display name.

import { afterEach, describe, expect, test } from "bun:test";

import { toUsername } from "@/oauth2/base-provider";
import type { BaseProvider } from "@/oauth2/base-provider";
import { Box } from "@/oauth2/box";
import { Facebook } from "@/oauth2/facebook";
import { Google } from "@/oauth2/google";
import { Lark } from "@/oauth2/lark";
import { Livechat } from "@/oauth2/livechat";
import { Microsoft } from "@/oauth2/microsoft";
import { Monday } from "@/oauth2/monday";
import { Notion } from "@/oauth2/notion";
import { Planningcenter } from "@/oauth2/planningcenter";
import { Spotify } from "@/oauth2/spotify";
import { Token } from "@/oauth2/token";
import { json, stubFetch } from "@test/support/fetch-stub";
import type { StubbedFetch } from "@test/support/fetch-stub";

let stub: StubbedFetch | undefined;

afterEach(() => {
  stub?.restore();
  stub = undefined;
});

describe("toUsername", () => {
  test("slugifies the display name without a delimiter", () => {
    expect(toUsername("Jane Doe")).toBe("janedoe");
    expect(toUsername("Zoë Müller")).toBe("zoemueller");
    expect(toUsername("Здравей, свят!")).toBe("zdraveisvqt");
    expect(toUsername("!@#")).toBe("");
  });
});

const cases: Array<[string, () => BaseProvider, unknown, string]> = [
  [
    "box",
    () => new Box(),
    { id: "1", name: "Box User", login: "box@example.com", status: "active" },
    "boxuser",
  ],
  [
    "facebook",
    () => new Facebook(),
    { id: "2", name: "Facebook User", picture: { data: { url: "" } } },
    "facebookuser",
  ],
  [
    "google",
    () => new Google(),
    { sub: "3", name: "Zoë Müller", picture: "", email: "", email_verified: true },
    "zoemueller",
  ],
  [
    "lark",
    () => new Lark(),
    { data: { union_id: "4", name: "Lark User", avatar_url: "" } },
    "larkuser",
  ],
  [
    "livechat",
    () => new Livechat(),
    { account_id: "5", name: "LiveChat User", email_verified: false },
    "livechatuser",
  ],
  [
    "microsoft",
    () => new Microsoft(),
    { id: "6", displayName: "Jane Doe", mail: "jane@example.com" },
    "janedoe",
  ],
  [
    "monday",
    () => new Monday(),
    {
      data: {
        me: {
          id: "7",
          enabled: true,
          name: "Monday User",
          email: "monday@example.com",
          is_verified: true,
          photo_small: "",
        },
      },
    },
    "mondayuser",
  ],
  [
    "notion",
    () => new Notion(),
    {
      avatar_url: "",
      bot: {
        owner: {
          type: "user",
          user: {
            avatar_url: "",
            id: "8",
            name: "Notion User",
            person: { email: "notion@example.com" },
          },
        },
        workspace_name: "Workspace",
      },
      id: "bot",
      name: "Integration",
      object: "user",
      request_id: "req",
      type: "bot",
    },
    "notionuser",
  ],
  [
    "planningcenter",
    () => new Planningcenter(),
    {
      data: {
        id: "9",
        type: "Person",
        Attributes: { name: "Planning User", status: "active", avatar: "" },
      },
    },
    "planninguser",
  ],
  [
    "spotify",
    () => new Spotify(),
    { id: "10", display_name: "Spotify User", images: [] },
    "spotifyuser",
  ],
];

describe("OAuth2 providers username from the display name", () => {
  for (const [name, makeProvider, body, expected] of cases) {
    test(name, async () => {
      const provider = makeProvider();
      const url = new URL(provider.userInfoURL);
      stub = stubFetch({ [url.origin + url.pathname]: () => json(body) });
      const user = await provider.fetchAuthUser(new Token({ accessToken: "abc" }));
      expect(user.username).toBe(expected);
    });
  }
});
