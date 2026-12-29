import { LIMITS, type FinishedStroke, type LayerTiles, type ServerMessage } from "../../../shared/realtime";
import { realtime } from "../realtime/client";
import { History } from "./history";
import { PaintLayer } from "./PaintLayer";
import { PeerCursors } from "./PeerCursors";
import { PeerPreviews } from "./PeerPreviews";
import type { PieceBaker } from "./PieceBaker";
import { Replays } from "./Replays";
import type { Scene } from "./scene";
import type { MarkerTexture, Strokes } from "./strokes";

/** The place's live room: what others draw shows up here, and what we draw is shared. */
export class LiveRoom {
  readonly history: History;
  readonly peers: PeerCursors;
  readonly replays: Replays;
  private readonly previews: PeerPreviews;
  private readonly layer: PaintLayer;
  private readonly scene: Scene;
  private readonly strokes: Strokes;
  private room: string | null = null;
  private off: (() => void) | null = null;
  /** Resolves once the drawings that were here when we came are on screen. */
  loaded: Promise<void> = Promise.resolve();
  private onLoaded: () => void = () => {};
  /** The ids of our own strokes here. */
  private readonly own = new Set<string>();
  /** Strokes being encoded for the room. */
  private readonly sharing = new Set<Promise<void>>();
  /** Done once everything shared so far is sent, and everything that arrived so far is on: strokes load and are
   * encoded side by side, but stay in the order they were painted (a big one took longer, and covered the small
   * ones painted over it). */
  private sent: Promise<void> = Promise.resolve();
  private added: Promise<void> = Promise.resolve();
  private ownChanges = false;
  private lastCursor = 0;
  private cursorShared = false;

  constructor(scene: Scene, strokes: Strokes, baker: PieceBaker) {
    this.scene = scene;
    this.strokes = strokes;
    this.history = new History(scene, strokes, this);
    this.replays = new Replays(scene, baker);
    this.peers = new PeerCursors(scene, id => this.replays.live(id)?.st);
    this.layer = new PaintLayer(scene, strokes);
    this.previews = new PeerPreviews(scene, this.peers, {
      swap: (remove, add) => {
        if (remove) strokes.remove(remove);
        if (add) strokes.add(add);
        scene.redraw();
      },
    });
  }

  /** Join this panorama's live room: others' cursors and strokes appear, ours are shared. */
  join(imageId: string): void {
    this.leaveRoom();
    this.room = imageId;
    this.loaded = new Promise((resolve) => { this.onLoaded = resolve; });
    this.off = realtime.on((msg) => this.receive(msg));
    realtime.join(imageId);
  }

  /**
   * Leaving the place: stop listening and leave its live room on the server. Without this the
   * connection stayed in the room, so coming back to the same place was ignored as "already
   * there" and its saved drawings never arrived until a reload.
   */
  leave(): void {
    this.leaveRoom();
    this.room = null;
    // a stroke finished just now may still be encoding: let it reach the room first
    if (this.sharing.size) realtime.leaveAfter(Promise.race([Promise.allSettled(this.sharing), new Promise((r) => setTimeout(r, 3000))]));
    else realtime.leave();
  }

  private leaveRoom(): void {
    this.off?.();
    this.off = null;
    this.added = Promise.resolve();
    this.layer.clear();
    // others' strokes in progress and cursors
    this.previews.clear();
    this.replays.clear();
    this.peers.clear();
  }

  /**
   * Share a finished stroke exactly as we see it: the baked bitmap (3D wrap + lighting
   * included) and its panorama grid. Called for every finished stroke.
   */
  share(tex: MarkerTexture): Promise<void> {
    this.ownChanges = true;
    const p = this.send(tex);
    this.sharing.add(p);
    void p.then(() => this.sharing.delete(p));
    return p;
  }

  /** Tell the room these finished strokes are gone (undo / eraser). */
  erase(textures: MarkerTexture[]): void {
    this.ownChanges = true;
    const ids = textures.map((t) => t.liveId).filter((id): id is string => !!id);
    if (ids.length) realtime.send({ t: "erase", ids });
  }

  /** Did we draw, undo or erase here since the last time this was asked? */
  takeOwnChanges(): boolean {
    const c = this.ownChanges;
    this.ownChanges = false;
    return c;
  }

  /** Share our brush position (panorama coords + angular radius), about 20 times a second at most. */
  shareCursor(b: [number, number], radiusPx: number, paint: string | null, force = false): void {
    const now = performance.now();
    if (!force && now - this.lastCursor < 50) return;
    this.cursorShared = true;
    this.lastCursor = now;
    realtime.send({ t: "cursor", u: b[0], v: b[1], radius: radiusPx * this.scene.radPerPx, paint: paint === "rainbow" ? null : paint });
  }

  /** Others stop seeing our ring (finger lifted, pointer left, over the sky). */
  hideCursor(): void {
    if (this.cursorShared) realtime.send({ t: "cursor_hide" });
    this.cursorShared = false;
  }

  private receive(msg: ServerMessage): void {
    switch (msg.t) {
      case "welcome":
        this.previews.clear();
        this.replays.clear();
        this.peers.clear();
        for (const p of msg.peers) this.peers.colors.set(p.id, p.color);
        void this.show(msg.strokes, msg.layer).then(this.onLoaded);
        return;
      case "full":
        void this.show(msg.strokes, msg.layer).then(this.onLoaded);
        return;
      case "flattened":
        // swap the separate strokes for the updated layer once its tiles are on screen
        if (this.room) void this.layer.apply(this.room, msg.tiles).then(() => this.added).then(() => this.dropFlattened(msg.ids));
        return;
      case "peer_join":
        this.peers.colors.set(msg.peer.id, msg.peer.color);
        return;
      case "peer_leave":
        this.peers.colors.delete(msg.id);
        this.peers.brush.delete(msg.id);
        this.peers.remove(msg.id);
        this.previews.end(msg.id);
        this.replays.remove(msg.id);
        return;
      case "cursor":
        this.peers.set(msg.from, msg);
        return;
      case "cursor_hide":
        this.peers.hide(msg.from);
        return;
      case "stroke_start":
        if (msg.seed !== undefined && msg.wpp !== undefined && this.replays.start(msg.from, msg)) return this.previews.end(msg.from);
        this.previews.start(msg.from, msg.color, msg.u, msg.v, msg.group);
        return;
      case "stroke_point": {
        const r = this.replays.live(msg.from);
        if (r && msg.pts) return this.replays.samples(r, msg.pts);
        this.previews.point(msg.from, msg.u, msg.v);
        return;
      }
      case "stroke_end": {
        const r = this.replays.live(msg.from);
        if (r) return this.replays.end(msg.from, r);
        this.previews.pieceEnded(msg.from);
        return;
      }
      case "stroke_done": {
        // the finished, lit bitmap replaces the live line once the whole stroke is over
        const from = msg.from, group = msg.stroke.strokeGroup;
        const dropReplay = this.replays.finished(from, group);
        void this.add(msg.stroke).then(() => {
          requestAnimationFrame(dropReplay);
          this.previews.finished(from, group);
        });
        return;
      }
      case "erase":
        void this.added.then(() => { if (this.strokes.removeShared(msg.ids)) this.scene.redraw(); });
        return;
    }
  }

  /** What's drawn here as we come in, or come back after losing the connection. */
  private async show(strokes: FinishedStroke[], layer?: LayerTiles): Promise<void> {
    const here = new Set(strokes.map((s) => s.id)), shared = this.strokes.list.filter((t) => t.liveId);
    const own = new Set(shared.filter((t) => this.own.has(t.liveId!)).map((t) => t.liveId!));
    await Promise.all([layer && this.layer.apply(this.room!, layer), ...strokes.filter((s) => !own.has(s.id)).map((s) => this.add(s))]);
    // what isn't separate any more is in the layer by now, or was erased while we were away
    const gone = shared.map((t) => t.liveId!).filter((id) => !here.has(id));
    this.history.forget(gone.filter((id) => own.has(id) && !realtime.isUnsent(id)));
    this.strokes.removeShared(gone.filter((id) => !own.has(id)));
    this.strokes.inOrder(strokes.map((s) => s.id));
    this.scene.redraw();
  }

  /** Add someone else's finished stroke (or replace it, e.g. after their redo), on top of those before it. */
  private add(s: FinishedStroke): Promise<void> {
    const room = this.room, loading = this.load(s);
    return (this.added = this.added.then(async () => {
      const tex = await loading;
      if (!tex || this.room !== room) return; // moved to another panorama meanwhile
      this.strokes.removeShared([s.id]);
      this.strokes.add(tex);
      this.scene.redraw();
    }));
  }

  private async load(s: FinishedStroke): Promise<MarkerTexture | null> {
    try {
      const blob = await (await fetch(s.image)).blob();
      const bitmap = await createImageBitmap(blob);
      const canvas = document.createElement("canvas");
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      canvas.getContext("2d")!.drawImage(bitmap, 0, 0);
      bitmap.close?.();
      return {
        canvas,
        gridBasic: s.gridBasic,
        gridRows: s.gridRows,
        gridCols: s.gridCols,
        srcWidth: s.srcWidth,
        srcHeight: s.srcHeight,
        referenceFov: s.referenceFov,
        toolType: s.toolType,
        liveId: s.id,
        opacity: 1,
        isRainbow: s.isRainbow,
      };
    } catch (err) {
      console.error("[realtime] could not add a shared stroke:", err);
      return null;
    }
  }

  /** Strokes that are now part of the paint layer: drop the separate copies (ours too: undo can't reach into the layer). */
  private dropFlattened(ids: string[]): void {
    this.history.forget(ids);
    if (this.strokes.removeShared(ids)) this.scene.redraw();
  }

  private send(tex: MarkerTexture): Promise<void> {
    if (!tex.canvas) return Promise.resolve();
    const room = realtime.current, id = (tex.liveId ??= crypto.randomUUID());
    this.own.add(id);
    const encoding = this.encode(tex.canvas).catch((e) => void console.warn("[realtime] could not share a stroke:", e));
    return (this.sent = this.sent.then(async () => {
      const image = await encoding;
      // undone while encoding: don't resurrect it for everyone else; or in another place by now
      if (!image || this.history.isUndone(tex) || realtime.current !== room) return;
      realtime.send({
        t: "stroke_done",
        stroke: {
          id,
          image,
          gridBasic: tex.gridBasic,
          gridRows: tex.gridRows,
          gridCols: tex.gridCols,
          srcWidth: tex.srcWidth,
          srcHeight: tex.srcHeight,
          referenceFov: tex.referenceFov,
          isRainbow: !!tex.isRainbow,
          toolType: tex.toolType,
          strokeGroup: tex.strokeGroup,
        },
      });
    }));
  }

  private async encode(canvas: HTMLCanvasElement): Promise<string | null> {
    // lossless, so others see the same edges as the drawer; a big stroke that wouldn't fit in a
    // message (base64 grows it by a third) goes lossy as before
    const webp = (q: number) => new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/webp", q));
    let blob = await webp(1);
    if (blob && blob.size > LIMITS.maxMessageBytes * 0.6) blob = await webp(0.9);
    const finalBlob = blob?.type === "image/webp" ? blob : await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    if (!finalBlob) return null;
    return new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as string);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(finalBlob);
    });
  }
}
