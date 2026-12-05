import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

// `next/font/google` resolves real font files at build time; the layout only
// needs the class names it contributes, so the factories are stubbed here.
vi.mock("next/font/google", () => {
  const font = () => ({ variable: "font-stub", className: "font-stub" });
  return {
    Space_Grotesk: font,
    Inter: font,
    IBM_Plex_Mono: font,
    Plus_Jakarta_Sans: font,
  };
});

import RootLayout from "./layout";

describe("root layout favicon", () => {
  it("declares the SVG favicon and no legacy icon reference", () => {
    const markup = renderToStaticMarkup(
      <RootLayout>
        <p>contenido</p>
      </RootLayout>,
    );

    expect(markup).toContain(
      '<link rel="icon" type="image/svg+xml" href="/favicon.svg"/>',
    );
    expect(markup).not.toMatch(/favicon\.ico/);
  });
});

/** The CSP allows this one inline script by hash, so its bytes are a contract:
 * any edit (even whitespace) silently breaks the hash and the guard stops
 * running before paint. Pinned here verbatim. */
const FOUC_GUARD_BODY = `(function(){try{var t=localStorage.getItem("dashboard-theme");if(t==="light"){document.documentElement.classList.add("light");}}catch(e){}})();`;

describe("root layout FOUC guard (S3d)", () => {
  it("inlines exactly one script with the pinned guard body", () => {
    const markup = renderToStaticMarkup(
      <RootLayout>
        <p>contenido</p>
      </RootLayout>,
    );

    const scripts = [...markup.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map(([, body]) => body);
    expect(scripts).toEqual([FOUC_GUARD_BODY]);
    // The guard is the only inner-HTML injection in the root layout.
    expect(markup.match(/dangerouslySetInnerHTML/g)).toBeNull();
  });

  it("keeps the guard synchronous and free of external sources", () => {
    const markup = renderToStaticMarkup(
      <RootLayout>
        <p>contenido</p>
      </RootLayout>,
    );

    const scriptTag = markup.match(/<script[^>]*>[\s\S]*?<\/script>/)?.[0] ?? "";
    expect(scriptTag).not.toContain("src=");
    expect(scriptTag).toContain('localStorage.getItem("dashboard-theme")');
    expect(scriptTag).toContain('classList.add("light")');
  });
});
