import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useTodayBogota } from "./useTodayBogota";

describe("useTodayBogota", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("refreshes at Bogotá midnight and cleans up its timer", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(new Date("2026-10-12T04:59:59.000Z")); // 23:59:59 Bogotá Oct 11
    const { result, unmount } = renderHook(() => useTodayBogota());
    expect(result.current).toBe("2026-10-11");
    expect(vi.getTimerCount()).toBe(1);
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(result.current).toBe("2026-10-12");
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("refreshes on visibilitychange and removes the listener on unmount", () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(new Date("2026-10-12T04:00:00.000Z"));
    const add = vi.spyOn(document, "addEventListener");
    const remove = vi.spyOn(document, "removeEventListener");
    const { result, unmount } = renderHook(() => useTodayBogota());
    expect(result.current).toBe("2026-10-11");
    vi.setSystemTime(new Date("2026-10-12T05:00:00.000Z"));
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(result.current).toBe("2026-10-12");
    expect(add).toHaveBeenCalledWith("visibilitychange", expect.any(Function));
    unmount();
    expect(remove).toHaveBeenCalledWith("visibilitychange", expect.any(Function));
  });
});
