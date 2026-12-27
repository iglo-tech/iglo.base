import { createSessionCache } from "@iglo.tech/iglo.base/ssr";
import { createReactRouterAuth } from "@iglo.tech/iglo.base/ssr/react-router";
import type { NextAuth } from "@iglo.tech/iglo.base/ssr/next";
import type { SvelteKitAuth } from "@iglo.tech/iglo.base/ssr/sveltekit";
import type { NuxtAuth } from "@iglo.tech/iglo.base/ssr/nuxt";
import type { AstroAuth } from "@iglo.tech/iglo.base/ssr/astro";
import type { ReactRouterAuth } from "@iglo.tech/iglo.base/ssr/react-router";
export const privateApp: ReactRouterAuth = createReactRouterAuth({
  mode: "server-only",
  url: "https://api.example.com",
  sessionCache: createSessionCache(),
});
export type Adapters = [NextAuth, SvelteKitAuth, NuxtAuth, AstroAuth, ReactRouterAuth];
