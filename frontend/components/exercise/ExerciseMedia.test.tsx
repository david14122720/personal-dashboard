import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { SWRConfig } from "swr";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import type {
  ExerciseCatalogWire,
  ExerciseMediaInput,
  ExerciseMediaWire,
} from "@/lib/api/exercise";
import ExerciseCredits from "./ExerciseCredits";
import ExerciseDetailModal from "./ExerciseDetailModal";
import ExerciseMedia from "./ExerciseMedia";

function makeMedia(
  overrides: Partial<ExerciseMediaWire> & { id: string },
): ExerciseMediaWire {
  return {
    exercise_id: "ex-1",
    type: "image",
    url: "https://cdn.jsdelivr.net/gh/example/pose.webp",
    position: 0,
    source: "free-exercise-db",
    license: null,
    attribution_text: null,
    match_confidence: "high",
    ...overrides,
  };
}

const originalMatchMedia = window.matchMedia;

function mockReducedMotion(matches: boolean): void {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: query === "(prefers-reduced-motion: reduce)" ? matches : false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}

let putCalls: Array<{ exerciseId: string; body: { media: ExerciseMediaInput[] } }> = [];
let deleteCalls: Array<{ exerciseId: string; mediaId: string }> = [];
let putError: { code: string; message: string } | null = null;
let deleteError: { code: string; message: string } | null = null;
let globalRows: ExerciseMediaWire[] = [];
let manualCounter = 0;

const server = setupServer(
  http.put(
    "http://test.local/api/exercise/catalog/:id/media",
    async ({ params, request }) => {
      const body = (await request.json()) as { media: ExerciseMediaInput[] };
      putCalls.push({ exerciseId: params.id as string, body });
      if (putError) {
        return HttpResponse.json(putError, { status: 422 });
      }
      const manual: ExerciseMediaWire[] = body.media.map((item, index) => {
        manualCounter += 1;
        return {
          id: `manual-${manualCounter}`,
          exercise_id: params.id as string,
          type: item.type ?? "image",
          url: item.url,
          position: 100 + index,
          source: item.source ?? "manual",
          license: item.license ?? null,
          attribution_text: item.attribution_text ?? null,
          match_confidence: "manual",
        };
      });
      return HttpResponse.json([...globalRows, ...manual]);
    },
  ),
  http.delete(
    "http://test.local/api/exercise/catalog/:id/media/:mediaId",
    ({ params }) => {
      deleteCalls.push({
        exerciseId: params.id as string,
        mediaId: params.mediaId as string,
      });
      if (deleteError) {
        return HttpResponse.json(deleteError, { status: 403 });
      }
      return new HttpResponse(null, { status: 204 });
    },
  ),
);

beforeAll(() => server.listen());
beforeEach(() => {
  putCalls = [];
  deleteCalls = [];
  putError = null;
  deleteError = null;
  globalRows = [];
  manualCounter = 0;
  mockReducedMotion(false);
});
afterEach(() => {
  server.resetHandlers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: originalMatchMedia,
  });
});
afterAll(() => server.close());

function catalogExercise(
  overrides: Partial<ExerciseCatalogWire> = {},
): ExerciseCatalogWire {
  return {
    id: "ex-1",
    name: "Band Pull Apart",
    force: "pull",
    level: "beginner",
    mechanic: "isolation",
    equipment: ["bands"],
    primary_muscles: ["shoulders"],
    secondary_muscles: ["traps"],
    instructions: ["Pull the band apart"],
    category: "strength",
    images: [],
    source: "free-exercise-db",
    name_es: "Apertura con banda",
    instructions_es: ["Separá la banda"],
    active: true,
    user_id: null,
    home_only: true,
    media: [],
    ...overrides,
  };
}

function renderDetail(exercise: ExerciseCatalogWire) {
  return render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <ExerciseDetailModal
        exercise={exercise}
        onClose={vi.fn()}
        onUseInRoutine={vi.fn()}
        onCreateManual={vi.fn()}
        onEdit={vi.fn()}
        onUpdated={vi.fn()}
        onDeleted={vi.fn()}
      />
    </SWRConfig>,
  );
}

describe("ExerciseMedia cascade", () => {
  it("bounds media to its container, contains images and wraps long captions", () => {
    const { container } = render(
      <ExerciseMedia
        media={[
          makeMedia({
            id: "m-1",
            url: "https://cdn.jsdelivr.net/gh/example/pose.webp",
            source: "free-exercise-db",
            license: "Unlicense (data); image license unclear",
            attribution_text:
              "Images from yuhonas/free-exercise-db @ d050df22ecb2f202e73363c6d0059d8a478de055; upstream image rights unclear",
          }),
        ]}
        name="Estiramiento dinámico de espalda"
        size="lg"
      />,
    );
    const figure = container.querySelector("figure");
    expect(figure).toHaveClass("min-w-0", "max-w-full");
    const image = screen.getByRole("img", {
      name: "Imagen de Estiramiento dinámico de espalda",
    });
    expect(image).toHaveClass("h-full", "w-full", "object-contain");
    const caption = container.querySelector("figcaption");
    expect(caption).toHaveClass("min-w-0", "break-words", "[overflow-wrap:anywhere]");
  });

  it("renders video before images, toggles pause/play and falls back on errors", () => {
    const playSpy = vi
      .spyOn(HTMLMediaElement.prototype, "play")
      .mockImplementation(() => Promise.resolve());
    const pauseSpy = vi
      .spyOn(HTMLMediaElement.prototype, "pause")
      .mockImplementation(() => {});
    const image = makeMedia({
      id: "img-1",
      type: "image",
      url: "https://cdn.jsdelivr.net/gh/example/pose.jpg",
      position: 0,
    });
    const video = makeMedia({
      id: "vid-1",
      type: "video",
      url: "https://cdn.jsdelivr.net/gh/example/demo.mp4",
      position: 1,
    });
    const gif = makeMedia({
      id: "gif-1",
      type: "gif",
      url: "https://cdn.jsdelivr.net/gh/example/demo.gif",
      position: 2,
    });
    const { container } = render(
      <ExerciseMedia media={[image, video, gif]} name="Press de banca" />,
    );

    const videoEl = container.querySelector("video");
    expect(videoEl).not.toBeNull();
    expect(videoEl).toHaveAttribute("src", video.url);
    expect(videoEl?.loop).toBe(true);
    expect(videoEl?.muted).toBe(true);
    expect(videoEl?.playsInline).toBe(true);
    expect(videoEl?.autoplay).toBe(true);
    expect(playSpy).toHaveBeenCalled();

    const toggle = screen.getByRole("button", { name: "Pausar" });
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(toggle);
    expect(screen.getByRole("button", { name: "Reproducir" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    expect(videoEl?.autoplay).toBe(false);
    expect(pauseSpy).toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Reproducir" }));
    expect(screen.getByRole("button", { name: "Pausar" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    fireEvent.error(videoEl as HTMLVideoElement);
    const gifImg = screen.getByRole("img", { name: "Imagen de Press de banca" });
    expect(gifImg).toHaveAttribute("src", gif.url);

    fireEvent.error(gifImg);
    const imageEl = screen.getByRole("img", { name: "Imagen de Press de banca" });
    expect(imageEl).toHaveAttribute("src", image.url);
    expect(screen.queryByRole("button", { name: /Pausar|Reproducir/ })).toBeNull();
  });

  it("alternates two images every second with pause/play and smooth opacity transitions", () => {
    vi.useFakeTimers();
    const first = makeMedia({
      id: "img-1",
      type: "image",
      url: "https://cdn.jsdelivr.net/gh/example/start.jpg",
      position: 0,
    });
    const second = makeMedia({
      id: "img-2",
      type: "image",
      url: "https://cdn.jsdelivr.net/gh/example/peak.jpg",
      position: 1,
    });
    const { container } = render(
      <ExerciseMedia media={[second, first]} name="Sentadilla" />,
    );

    const activeImg = () =>
      screen.getByRole("img", { name: "Imagen de Sentadilla" });
    expect(activeImg()).toHaveAttribute("src", first.url);
    expect(container.querySelectorAll("img")).toHaveLength(2);
    expect(activeImg()).toHaveClass("opacity-100", "transition-opacity");
    const inactive = Array.from(container.querySelectorAll("img")).find(
      (img) => img.getAttribute("src") === second.url,
    );
    expect(inactive).toHaveClass("opacity-0");
    expect(inactive).toHaveAttribute("aria-hidden", "true");

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(activeImg()).toHaveAttribute("src", second.url);

    fireEvent.click(screen.getByRole("button", { name: "Pausar" }));
    act(() => {
      vi.advanceTimersByTime(2500);
    });
    expect(activeImg()).toHaveAttribute("src", second.url);

    fireEvent.click(screen.getByRole("button", { name: "Reproducir" }));
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(activeImg()).toHaveAttribute("src", first.url);
  });

  it("respects reduced motion: first frame fixed with a play button, also for gif and video", () => {
    mockReducedMotion(true);
    const first = makeMedia({
      id: "img-1",
      url: "https://cdn.jsdelivr.net/gh/example/start.jpg",
      position: 0,
    });
    const second = makeMedia({
      id: "img-2",
      url: "https://cdn.jsdelivr.net/gh/example/peak.jpg",
      position: 1,
    });
    vi.useFakeTimers();

    const imagesView = render(
      <ExerciseMedia media={[first, second]} name="Sentadilla" />,
    );
    expect(
      screen.getByRole("img", { name: "Imagen de Sentadilla" }),
    ).toHaveAttribute("src", first.url);
    expect(screen.getByRole("button", { name: "Reproducir" })).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(
      screen.getByRole("img", { name: "Imagen de Sentadilla" }),
    ).toHaveAttribute("src", first.url);
    fireEvent.click(screen.getByRole("button", { name: "Reproducir" }));
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(
      screen.getByRole("img", { name: "Imagen de Sentadilla" }),
    ).toHaveAttribute("src", second.url);
    imagesView.unmount();

    const gif = makeMedia({
      id: "gif-1",
      type: "gif",
      url: "https://cdn.jsdelivr.net/gh/example/demo.gif",
    });
    const gifView = render(
      <ExerciseMedia media={[gif]} name="Jumping Jacks" />,
    );
    expect(screen.queryByRole("img")).toBeNull();
    expect(screen.getByText("Animación en pausa")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reproducir" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Reproducir" }));
    expect(screen.getByRole("img", { name: "Imagen de Jumping Jacks" })).toHaveAttribute(
      "src",
      gif.url,
    );
    gifView.unmount();

    const video = makeMedia({
      id: "vid-1",
      type: "video",
      url: "https://cdn.jsdelivr.net/gh/example/demo.mp4",
    });
    const videoView = render(
      <ExerciseMedia media={[video]} name="Press de banca" />,
    );
    const videoEl = videoView.container.querySelector("video");
    expect(videoEl?.autoplay).toBe(false);
    expect(screen.getByRole("button", { name: "Reproducir" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Reproducir" }));
    expect(screen.getByRole("button", { name: "Pausar" })).toBeInTheDocument();
  });

  it("shows a single image with alt and degrades to the next tier or search fallback on error", () => {
    const broken = makeMedia({
      id: "img-break",
      url: "https://cdn.jsdelivr.net/gh/example/broken.jpg",
    });
    const youtube = makeMedia({
      id: "yt-1",
      type: "youtube",
      url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    });
    const firstView = render(
      <ExerciseMedia media={[broken, youtube]} name="Remo" />,
    );
    const img = screen.getByRole("img", { name: "Imagen de Remo" });
    expect(img).toHaveAttribute("src", broken.url);
    expect(screen.queryByRole("iframe")).toBeNull();
    fireEvent.error(img);
    expect(screen.getByRole("button", { name: "Ver video" })).toBeInTheDocument();
    expect(screen.queryByRole("img")).toBeNull();
    firstView.unmount();

    const secondView = render(
      <ExerciseMedia media={[broken]} name="Remo" />,
    );
    fireEvent.error(screen.getByRole("img", { name: "Imagen de Remo" }));
    expect(screen.getByRole("link", { name: "Buscar demo en YouTube" })).toBeInTheDocument();
    secondView.unmount();
  });

  it("shows YouTube placeholder without iframe until Ver video, then embeds youtube-nocookie", () => {
    const youtube = makeMedia({
      id: "yt-1",
      type: "youtube",
      url: "https://youtu.be/dQw4w9WgXcQ",
      position: 0,
      source: "exercemus",
      license: "CC BY-SA 4.0",
      attribution_text: "Video por autora / exercemus",
    });
    const { container } = render(
      <ExerciseMedia media={[youtube]} name="Press de banca" />,
    );

    expect(container.querySelector("iframe")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    const watch = screen.getByRole("button", { name: "Ver video" });
    expect(watch).toBeInTheDocument();
    expect(screen.getByText("Video por autora / exercemus")).toBeInTheDocument();

    fireEvent.click(watch);
    const iframe = container.querySelector("iframe");
    expect(iframe).not.toBeNull();
    expect(iframe).toHaveAttribute(
      "src",
      "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ",
    );
    expect(iframe).toHaveAttribute("title", "Video de Press de banca en YouTube");
    expect(iframe).toHaveAttribute("loading", "lazy");
    expect(iframe?.hasAttribute("allowfullscreen")).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Ocultar video" }));
    expect(container.querySelector("iframe")).toBeNull();
    expect(screen.getByRole("button", { name: "Ver video" })).toBeInTheDocument();
  });

  it("shows the inert placeholder and encoded YouTube search link when there is no media", () => {
    const { container } = render(
      <ExerciseMedia media={[]} name="Jumping Jacks" />,
    );
    expect(container.querySelector("iframe")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("svg")).not.toBeNull();
    const link = screen.getByRole("link", { name: "Buscar demo en YouTube" });
    expect(link).toHaveAttribute(
      "href",
      "https://www.youtube.com/results?search_query=Jumping%20Jacks%20exercise%20how%20to",
    );
    expect(link).toHaveAttribute("target", "_blank");
    expect(link.getAttribute("rel")).toContain("noreferrer");
    expect(link.getAttribute("rel")).toContain("noopener");
  });

  it("shows attribution visibly and keeps source/license in accessible text for compact sizes", () => {
    const repdb = makeMedia({
      id: "repdb-1",
      source: "repdb",
      license: "RepDB Free Tier License v1.0",
      attribution_text: "Exercise data by RepDB (repdb.co)",
    });
    const detailView = render(
      <ExerciseMedia media={[repdb]} name="Saltos de tijera" size="md" />,
    );
    expect(
      screen.getByText("Exercise data by RepDB (repdb.co)"),
    ).toBeInTheDocument();
    expect(screen.getByText("Fuente: repdb")).toBeInTheDocument();
    expect(
      screen.getByText("Licencia: RepDB Free Tier License v1.0"),
    ).toBeInTheDocument();
    detailView.unmount();

    const compact = render(
      <ExerciseMedia media={[repdb]} name="Saltos de tijera" size="sm" />,
    );
    const figure = compact.container.querySelector("figure");
    expect(figure?.getAttribute("title")).toContain(
      "Exercise data by RepDB (repdb.co)",
    );
    expect(figure).toHaveTextContent("Fuente: repdb");
    expect(figure).toHaveTextContent("Licencia: RepDB Free Tier License v1.0");
  });
});

describe("ExerciseDetailModal manual media", () => {
  it("lists global and manual media, adds a validated URL with PUT, and removes only manual media", async () => {
    const globalImage = makeMedia({
      id: "global-1",
      type: "image",
      url: "https://cdn.jsdelivr.net/gh/example/global.webp",
      source: "repdb",
      license: "RepDB Free Tier License v1.0",
      attribution_text: "Exercise data by RepDB (repdb.co)",
      match_confidence: "exact",
      position: 0,
    });
    const existingManual = makeMedia({
      id: "manual-old",
      type: "youtube",
      url: "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ",
      source: "manual",
      match_confidence: "manual",
      position: 1,
    });
    globalRows = [globalImage];
    renderDetail(
      catalogExercise({ media: [globalImage, existingManual] }),
    );

    const list = screen.getByRole("list", { name: "Medios del ejercicio" });
    expect(within(list).getByText("Exercise data by RepDB (repdb.co)")).toBeInTheDocument();
    expect(
      within(list).getByText(/RepDB Free Tier License v1\.0/),
    ).toBeInTheDocument();
    expect(within(list).getByText(existingManual.url)).toBeInTheDocument();
    expect(
      within(list).getByRole("button", {
        name: "Quitar medio YouTube de Apertura con banda",
      }),
    ).toBeInTheDocument();
    expect(
      within(list).queryByRole("button", {
        name: "Quitar medio Imagen de Apertura con banda",
      }),
    ).toBeNull();

    const urlInput = screen.getByLabelText("URL del medio (YouTube o imagen)");
    const typeSelect = screen.getByLabelText("Tipo (opcional)");
    const addButton = screen.getByRole("button", { name: "Agregar medio" });
    expect(addButton).toHaveClass("min-h-11");
    expect(urlInput).toHaveClass("min-h-11");
    expect(typeSelect).toHaveClass("min-h-11");

    fireEvent.change(urlInput, { target: { value: "https://example.com/pose.jpg" } });
    fireEvent.click(addButton);
    expect(await screen.findByRole("alert")).toHaveTextContent("Host no permitido");
    expect(putCalls).toHaveLength(0);

    fireEvent.change(urlInput, {
      target: { value: "http://cdn.jsdelivr.net/gh/example/pose.jpg" },
    });
    fireEvent.click(addButton);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "La URL debe usar https://.",
    );
    expect(putCalls).toHaveLength(0);

    const newUrl = "https://raw.githubusercontent.com/example/pose.jpg";
    fireEvent.change(urlInput, { target: { value: newUrl } });
    fireEvent.change(typeSelect, { target: { value: "image" } });
    fireEvent.click(addButton);

    await waitFor(() => expect(putCalls).toHaveLength(1));
    expect(putCalls[0]).toEqual({
      exerciseId: "ex-1",
      body: {
        media: [
          {
            type: "youtube",
            url: existingManual.url,
            source: "manual",
          },
          {
            type: "image",
            url: newUrl,
            source: "manual",
          },
        ],
      },
    });
    expect(await screen.findByRole("status")).toHaveTextContent("Medio agregado.");
    expect(await within(list).findByText(newUrl)).toBeInTheDocument();
    expect(
      within(list).getByRole("button", {
        name: "Quitar medio Imagen de Apertura con banda",
      }),
    ).toBeInTheDocument();
    expect(
      within(list).getAllByRole("button", { name: /Quitar medio/ }),
    ).toHaveLength(2);

    const removeExisting = within(list).getByRole("button", {
      name: "Quitar medio YouTube de Apertura con banda",
    });
    expect(removeExisting).toHaveClass("min-h-11");
    fireEvent.click(removeExisting);
    await waitFor(() => expect(deleteCalls).toHaveLength(1));
    expect(deleteCalls[0]).toEqual({ exerciseId: "ex-1", mediaId: "manual-1" });
    expect(await screen.findByRole("status")).toHaveTextContent("Medio quitado.");
    expect(within(list).queryByText(existingManual.url)).toBeNull();
    expect(
      within(list).getAllByRole("button", { name: /Quitar medio/ }),
    ).toHaveLength(1);
    expect(within(list).getByText("Exercise data by RepDB (repdb.co)")).toBeInTheDocument();
  });

  it("surfaces server validation and remove errors without dropping media", async () => {
    const manual = makeMedia({
      id: "manual-1",
      type: "image",
      url: "https://cdn.jsdelivr.net/gh/example/manual.jpg",
      source: "manual",
      match_confidence: "manual",
    });
    globalRows = [];
    renderDetail(catalogExercise({ media: [manual] }));

    fireEvent.change(screen.getByLabelText("URL del medio (YouTube o imagen)"), {
      target: { value: "https://cdn.jsdelivr.net/gh/example/new.jpg" },
    });
    putError = {
      code: "VALIDATION_ERROR",
      message: "la misma URL de medio está repetida en la lista",
    };
    fireEvent.click(screen.getByRole("button", { name: "Agregar medio" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "la misma URL de medio está repetida en la lista",
    );
    expect(putCalls).toHaveLength(1);

    deleteError = { code: "FORBIDDEN", message: "no permitido" };
    fireEvent.click(
      screen.getByRole("button", {
        name: "Quitar medio Imagen de Apertura con banda",
      }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "No se pudo quitar el medio. Inténtalo de nuevo.",
    );
    expect(
      screen.getByRole("list", { name: "Medios del ejercicio" }),
    ).toHaveTextContent("https://cdn.jsdelivr.net/gh/example/manual.jpg");
    expect(deleteCalls).toEqual([{ exerciseId: "ex-1", mediaId: "manual-1" }]);
  });
});

describe("ExerciseCredits", () => {
  it("renders every source, license, required attribution and safe external links", () => {
    render(
      <ExerciseCredits attributions={["Exercise data by RepDB (repdb.co)"]} />,
    );
    expect(screen.getByRole("heading", { name: "Créditos" })).toBeInTheDocument();
    expect(screen.getByText(/yuhonas\/free-exercise-db \(Unlicense\)/)).toBeInTheDocument();
    expect(screen.getByText(/licencia de las imágenes no es clara/)).toBeInTheDocument();
    expect(screen.getByText(/RepDB Free Tier License v1\.0/)).toBeInTheDocument();
    expect(screen.getAllByText("Exercise data by RepDB (repdb.co)").length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText(/exercemus\/exercises/).length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText(/CC BY-SA/).length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText(/wger\.de\/exercises\.json/).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("Medios manuales")).toBeInTheDocument();
    expect(screen.getByText(/licencia propia o libre/)).toBeInTheDocument();

    const links = screen.getAllByRole("link");
    expect(links.length).toBeGreaterThanOrEqual(4);
    for (const link of links) {
      expect(link).toHaveAttribute("target", "_blank");
      expect(link.getAttribute("rel")).toContain("noreferrer");
      expect(link.getAttribute("rel")).toContain("noopener");
    }
    expect(
      screen.getByRole("link", { name: /repdb\.co/ }),
    ).toHaveAttribute("href", "https://repdb.co");
  });
});
