"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { ExerciseMediaWire } from "@/lib/api/exercise";
import { usePrefersReducedMotion } from "@/lib/dashboard/useReducedMotion";
import {
  normalizeYouTubeEmbedUrl,
  sortExerciseMedia,
  youTubeSearchUrl,
} from "@/lib/exercise/media";
import { t } from "@/lib/i18n";
import { DumbbellIcon, PauseIcon, PlayIcon } from "./ExerciseIcons";

export type ExerciseMediaSize = "sm" | "md" | "lg";

const FIGURE_SIZE: Record<ExerciseMediaSize, string> = {
  sm: "w-20 max-w-full shrink-0",
  md: "w-full max-w-full",
  lg: "w-full max-w-full",
};

const STAGE_SIZE: Record<ExerciseMediaSize, string> = {
  sm: "h-20 w-20",
  md: "h-44 w-full",
  lg: "h-56 w-full sm:h-64",
};

const CONTROL_BUTTON =
  "absolute bottom-1.5 right-1.5 z-10 inline-flex h-11 w-11 items-center justify-center rounded-lg border border-hair bg-panel/95 text-instrument shadow-sm transition-colors hover:bg-card focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-signal";

const ATTRIBUTION_LINK_BUTTON =
  "inline-flex min-h-11 items-center justify-center rounded-lg border border-signal/40 bg-signal/15 px-3.5 text-xs font-semibold text-signal-soft transition-colors hover:bg-signal/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-signal disabled:cursor-not-allowed disabled:opacity-50";

const EMPTY_FAILED_IDS: Set<string> = new Set();

function isJsdomEnvironment(): boolean {
  return typeof navigator !== "undefined" && /jsdom/i.test(navigator.userAgent);
}

function isMockFunction(fn: unknown): boolean {
  if (typeof fn !== "function") return false;
  const candidate = fn as { _isMockFunction?: boolean; mock?: unknown };
  return Boolean(candidate._isMockFunction || candidate.mock);
}

/** jsdom logs "Not implemented" for media methods even inside try/catch.
 * Skip the native jsdom stub while still exercising real browsers and test
 * spies/mocks. */
function invokeMediaMethod(
  element: HTMLVideoElement,
  method: "play" | "pause",
): void {
  const methodFn = element[method];
  if (typeof methodFn !== "function") return;
  if (isJsdomEnvironment() && !isMockFunction(methodFn)) return;
  try {
    const result = methodFn.call(element) as Promise<void> | undefined;
    if (result && typeof result.catch === "function") {
      result.catch(() => {});
    }
  } catch {
    // Autoplay can be blocked or media unsupported; controls stay usable.
  }
}

function PlaybackButton({
  playing,
  onClick,
}: {
  playing: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={playing ? t("exercise.media.pause") : t("exercise.media.play")}
      aria-pressed={playing}
      title={playing ? t("exercise.media.pause") : t("exercise.media.play")}
      className={CONTROL_BUTTON}
    >
      {playing ? <PauseIcon className="h-4 w-4" /> : <PlayIcon className="h-4 w-4" />}
    </button>
  );
}

export default function ExerciseMedia({
  media,
  name,
  size = "md",
  className,
  showAttribution,
}: {
  media: ExerciseMediaWire[];
  name: string;
  size?: ExerciseMediaSize;
  className?: string;
  showAttribution?: boolean;
}) {
  const reducedMotion = usePrefersReducedMotion();
  const signature = useMemo(
    () => media.map((item) => `${item.id}:${item.position}:${item.url}`).join("|"),
    [media],
  );
  const [playState, setPlayState] = useState<{
    signature: string;
    playing: boolean;
    gifLoaded: boolean;
  }>(() => ({
    signature,
    playing: !reducedMotion,
    gifLoaded: !reducedMotion,
  }));
  const [frameState, setFrameState] = useState<{
    signature: string;
    index: number;
  }>(() => ({ signature, index: 0 }));
  const [youtubeState, setYoutubeState] = useState<{
    signature: string;
    active: boolean;
  }>(() => ({ signature, active: false }));
  const [failedState, setFailedState] = useState<{
    signature: string;
    ids: Set<string>;
  }>(() => ({ signature, ids: new Set() }));
  const videoRef = useRef<HTMLVideoElement | null>(null);

  const isPlaying =
    playState.signature === signature ? playState.playing : !reducedMotion;
  const gifLoaded =
    playState.signature === signature ? playState.gifLoaded : !reducedMotion;
  const frameIndex =
    frameState.signature === signature ? frameState.index : 0;
  const youtubeActive =
    youtubeState.signature === signature ? youtubeState.active : false;
  const failedIds =
    failedState.signature === signature ? failedState.ids : EMPTY_FAILED_IDS;

  const sorted = useMemo(() => sortExerciseMedia(media), [media]);
  const usable = sorted.filter(
    (item) => item.url.trim() !== "" && !failedIds.has(item.id),
  );
  const motionMedia = usable.filter(
    (item) => item.type === "video" || item.type === "gif",
  );
  const images = usable.filter((item) => item.type === "image");
  const youtubeMedia = usable.filter(
    (item) => item.type === "youtube" && normalizeYouTubeEmbedUrl(item.url) !== null,
  );

  let tier: "video" | "gif" | "images" | "image" | "youtube" | "none" = "none";
  let activeMedia: ExerciseMediaWire | null = null;
  if (motionMedia.length > 0) {
    activeMedia = motionMedia[0];
    tier = activeMedia.type === "video" ? "video" : "gif";
  } else if (images.length >= 2) {
    tier = "images";
    activeMedia = images[frameIndex % images.length] ?? images[0] ?? null;
  } else if (images.length === 1) {
    tier = "image";
    activeMedia = images[0];
  } else if (youtubeMedia.length > 0) {
    tier = "youtube";
    activeMedia = youtubeMedia[0];
  }

  const youtubeEmbedUrl =
    tier === "youtube" && activeMedia
      ? normalizeYouTubeEmbedUrl(activeMedia.url)
      : null;

  useEffect(() => {
    if (tier !== "images" || !isPlaying || images.length < 2) return;
    const timer = window.setInterval(() => {
      setFrameState((current) => {
        const currentIndex =
          current.signature === signature ? current.index : 0;
        return {
          signature,
          index: (currentIndex + 1) % images.length,
        };
      });
    }, 1000);
    return () => window.clearInterval(timer);
  }, [tier, isPlaying, images.length, signature]);

  useEffect(() => {
    if (tier !== "video") return;
    const element = videoRef.current;
    if (!element) return;
    if (isPlaying) invokeMediaMethod(element, "play");
    else invokeMediaMethod(element, "pause");
  }, [tier, isPlaying, activeMedia?.id]);

  function markFailed(id: string): void {
    setFailedState((current) => {
      const currentIds =
        current.signature === signature ? current.ids : EMPTY_FAILED_IDS;
      if (currentIds.has(id)) {
        return current.signature === signature
          ? current
          : { signature, ids: currentIds };
      }
      const next = new Set(currentIds);
      next.add(id);
      return { signature, ids: next };
    });
  }

  function togglePlayback(): void {
    const next = !isPlaying;
    setPlayState({
      signature,
      playing: next,
      gifLoaded: gifLoaded || (next && tier === "gif"),
    });
  }

  const attributionText = activeMedia?.attribution_text?.trim() ?? "";
  const source = activeMedia?.source?.trim() ?? "";
  const license = activeMedia?.license?.trim() ?? "";
  const attributionParts: string[] = [];
  if (attributionText) attributionParts.push(attributionText);
  if (source) attributionParts.push(t("exercise.media.sourceLabel", { source }));
  if (license) attributionParts.push(t("exercise.media.licenseLabel", { license }));
  const attributionSummary = attributionParts.join(" · ");
  const visibleAttribution = showAttribution ?? size !== "sm";
  const showVisibleAttribution =
    visibleAttribution && (attributionText !== "" || license !== "");

  const captionContent =
    attributionSummary !== "" ? (
      <>
        {attributionText ? <span>{attributionText}</span> : null}
        {attributionText && (source || license) ? (
          <span aria-hidden="true"> · </span>
        ) : null}
        {source ? (
          <span>{t("exercise.media.sourceLabel", { source })}</span>
        ) : null}
        {source && license ? <span aria-hidden="true"> · </span> : null}
        {license ? (
          <span>{t("exercise.media.licenseLabel", { license })}</span>
        ) : null}
      </>
    ) : null;

  return (
    <figure
      className={`flex min-w-0 max-w-full flex-col gap-1.5 ${FIGURE_SIZE[size]} ${
        className ?? ""
      }`}
      title={attributionSummary || undefined}
      aria-label={attributionSummary || undefined}
    >
      <div
        className={`relative flex ${STAGE_SIZE[size]} items-center justify-center overflow-hidden rounded-xl border border-hair bg-card`}
      >
        {tier === "video" && activeMedia ? (
          <>
            <video
              key={activeMedia.id}
              ref={videoRef}
              src={activeMedia.url}
              autoPlay={isPlaying}
              loop
              muted
              playsInline
              preload={isPlaying ? "auto" : "metadata"}
              aria-label={t("exercise.media.videoAria", { name })}
              onError={() => markFailed(activeMedia.id)}
              className="h-full w-full object-contain"
            />
            <PlaybackButton playing={isPlaying} onClick={togglePlayback} />
          </>
        ) : null}

        {tier === "gif" && activeMedia ? (
          <>
            {gifLoaded ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={activeMedia.url}
                alt={t("exercise.media.imageAlt", { name })}
                loading="lazy"
                onError={() => markFailed(activeMedia.id)}
                className="h-full w-full object-contain"
              />
            ) : (
              <div className="flex h-full w-full flex-col items-center justify-center gap-1 bg-card px-2 text-center text-[11px] leading-4 text-muted">
                <DumbbellIcon className="h-6 w-6" />
                <span>{t("exercise.media.pausedGif")}</span>
              </div>
            )}
            <PlaybackButton playing={isPlaying} onClick={togglePlayback} />
          </>
        ) : null}

        {tier === "images"
          ? images.map((item) => {
              const isActive = item.id === activeMedia?.id;
              return (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  key={item.id}
                  src={item.url}
                  alt={
                    isActive
                      ? t("exercise.media.imageAlt", { name })
                      : ""
                  }
                  aria-hidden={!isActive}
                  loading="lazy"
                  onError={() => markFailed(item.id)}
                  className={`absolute inset-0 h-full w-full object-contain transition-opacity duration-300 motion-reduce:transition-none ${
                    isActive ? "opacity-100" : "opacity-0"
                  }`}
                />
              );
            })
          : null}

        {tier === "images" ? (
          <PlaybackButton playing={isPlaying} onClick={togglePlayback} />
        ) : null}

        {tier === "image" && activeMedia ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={activeMedia.url}
            alt={t("exercise.media.imageAlt", { name })}
            loading="lazy"
            onError={() => markFailed(activeMedia.id)}
            className="h-full w-full object-contain"
          />
        ) : null}

        {tier === "youtube" && activeMedia && youtubeEmbedUrl ? (
          youtubeActive ? (
            <>
              <iframe
                src={youtubeEmbedUrl}
                title={t("exercise.media.youtubeTitle", { name })}
                loading="lazy"
                allowFullScreen
                referrerPolicy="strict-origin-when-cross-origin"
                className="absolute inset-0 h-full w-full border-0"
              />
              <button
                type="button"
                onClick={() =>
                  setYoutubeState({ signature, active: false })
                }
                className="absolute right-1.5 top-1.5 z-10 inline-flex min-h-11 items-center justify-center rounded-lg border border-hair bg-panel/95 px-2.5 text-[11px] font-semibold text-instrument shadow-sm transition-colors hover:bg-card focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-signal"
              >
                {t("exercise.media.hideVideo")}
              </button>
            </>
          ) : (
            <div className="flex h-full w-full flex-col items-center justify-center gap-2 bg-card p-3 text-center">
              <span
                aria-hidden="true"
                className="flex h-11 w-11 items-center justify-center rounded-full border border-hair bg-panel text-signal"
              >
                <PlayIcon className="h-4 w-4" />
              </span>
              <p className="font-mono text-[10px] font-bold uppercase leading-3 tracking-[0.08em] text-muted">
                {t("exercise.media.youtubePlaceholder")}
              </p>
              <button
                type="button"
                onClick={() => setYoutubeState({ signature, active: true })}
                className={ATTRIBUTION_LINK_BUTTON}
              >
                {t("exercise.media.watchVideo")}
              </button>
            </div>
          )
        ) : null}

        {tier === "none" ? (
          <div className="flex h-full w-full flex-col items-center justify-center gap-2 bg-card p-3 text-center text-muted">
            <DumbbellIcon className="h-7 w-7" />
            <a
              href={youTubeSearchUrl(name)}
              target="_blank"
              rel="noreferrer noopener"
              title={t("exercise.media.searchTitle", { name })}
              className="inline-flex min-h-11 items-center justify-center rounded-lg border border-hair bg-panel px-3 text-xs font-semibold text-signal transition-colors hover:border-hair-strong hover:bg-card focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-signal"
            >
              {t("exercise.media.searchYouTube")}
            </a>
          </div>
        ) : null}
      </div>

      {captionContent ? (
        showVisibleAttribution ? (
          <figcaption className="min-w-0 break-words text-[11px] leading-4 text-muted [overflow-wrap:anywhere]">
            {captionContent}
          </figcaption>
        ) : (
          <figcaption className="sr-only">{captionContent}</figcaption>
        )
      ) : null}
    </figure>
  );
}
