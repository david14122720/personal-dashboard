import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";

const eslintConfig = defineConfig([
  ...nextVitals,
  {
    rules: {
      // Shipped code must not inject raw HTML (the only sanctioned use is the
      // FOUC guard in app/layout.tsx, disabled inline with a justification) and
      // must not build script: URLs from untrusted values.
      "react/no-danger": "error",
      "no-script-url": "error",
      // Shipped code logs nothing; test/e2e files may.
      "no-console": "error",
      // The React Compiler rules shipped with eslint-config-next 16 flag
      // pre-existing patterns this work unit does not refactor: mount-time
      // state hydration/clock reads and `void refresh()` inside useEffect
      // (8 sites: AppShell x2, DashboardHome, TodayHabits, MovementHistory,
      // HabitCreateModal, ApiTokensPanel, SessionsPanel) plus one impure
      // Date.now() during render (ProductivityScreens). Kept as warnings so
      // they stay visible without hiding them behind an off switch.
      "react-hooks/set-state-in-effect": "warn",
      "react-hooks/purity": "warn",
    },
  },
  {
    files: ["**/*.test.ts", "**/*.test.tsx", "**/*.spec.ts", "**/*.spec.tsx", "e2e/**"],
    rules: { "no-console": "off" },
  },
  // `globalIgnores` replaces the defaults shipped by eslint-config-next, so the
  // generated Next.js outputs are listed again alongside the local ones.
  globalIgnores([".next/**", "out/**", "build/**", "node_modules/**", "coverage/**", "next-env.d.ts"]),
]);

export default eslintConfig;
