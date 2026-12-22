type Transform = [
    cx: number,
    cy: number,
    width: number,
    height: number,
    scaleX: number,
    scaleY: number,
    rotation: number
];

/** Keep the latest transform per layer until the next paint. All members of
 * a group share one packet and one wall time anchor. */
export class EditorMoves {
    private pending = new Map<number, Transform>();
    private frame?: number;
    constructor(private send: (data: ArrayBuffer) => void) {}

    queue = (id: number, ...pose: Transform) => {
        this.pending.set(id, pose);
        this.frame ??= requestAnimationFrame(this.flush);
    };

    discard(id: number) {
        this.pending.delete(id);
        if (!this.pending.size) this.cancel();
    }

    cancel = () => {
        if (this.frame !== undefined) cancelAnimationFrame(this.frame);
        this.frame = undefined;
        this.pending.clear();
    };

    flush = () => {
        if (!this.pending.size) return;
        const view = new DataView(new ArrayBuffer(3 + 30 * this.pending.size));
        view.setUint8(0, 5);
        view.setUint16(1, this.pending.size, true);
        let offset = 3;
        for (const [id, pose] of this.pending) {
            view.setUint16(offset, id, true);
            for (let i = 0; i < pose.length; i++)
                view.setFloat32(offset + 2 + i * 4, pose[i], true);
            offset += 30;
        }
        this.cancel();
        this.send(view.buffer);
    };
}
