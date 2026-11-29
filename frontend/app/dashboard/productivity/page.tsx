"use client";

import { useEffect } from "react";
import { ProductivityScreensShell } from "@/components/containers/ProductivityScreens";
import { checkSession } from "@/lib/api/client";

export default function ProductivityPage() {
  useEffect(() => {
    // S5: the browser session lives in the HttpOnly `pd_session` cookie;
    // `GET /me` is the only gate, and a 401 redirects to /login/ centrally.
    void checkSession();
  }, []);

  return <ProductivityScreensShell />;
}
