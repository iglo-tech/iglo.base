import { env } from "$env/dynamic/private";
import type { PageServerLoad } from "./$types";

export const load: PageServerLoad = async ({ locals }) => {
  const browser = await locals.pbBrowserToken();
  return {
    // the URL the browser reaches iglo.base at
    url: browser ? env.PB_PUBLIC_URL : undefined,
    browser,
  };
};
