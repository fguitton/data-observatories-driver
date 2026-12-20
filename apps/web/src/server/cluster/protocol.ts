import { z } from '~/lib/zod';

const wall = z.string().min(1).max(256);
const revision = z.number().int().positive();
const address = z.object({
    projectId: z.string(),
    commitId: z.string(),
    slideId: z.string(),
    targets: z.array(z.tuple([wall, revision])).min(1)
});

export const relaySchema = z.discriminatedUnion('kind', [
    z.object({
        kind: z.literal('device_control'),
        deviceId: wall,
        action: z.enum(['disconnect', 'reboot']),
        publicKey: z.string().optional()
    }),
    z.object({
        kind: z.literal('wall_reboot'),
        wallId: wall,
        request: z.uuid(),
        node: z.object({ c: z.number().int(), r: z.number().int() }).optional()
    }),
    z.object({
        kind: z.literal('wall_reboot_result'),
        request: z.uuid(),
        sent: z.number().int().nonnegative()
    }),
    z.object({
        kind: z.literal('wall_identify'),
        wallId: wall,
        request: z.uuid(),
        until: z.number().int().nonnegative(),
        columns: z.number().int().positive(),
        node: z.object({ c: z.number().int(), r: z.number().int() }).optional()
    }),
    /** One screen on the sending gateway answered an Identify. */
    z.object({
        kind: z.literal('wall_identify_reply'),
        request: z.uuid(),
        c: z.number().int().nonnegative(),
        r: z.number().int().nonnegative()
    }),
    z.object({ kind: z.literal('canvas_flush'), commitId: z.string(), request: z.string() }),
    z.object({ kind: z.literal('canvas_flushed'), request: z.string(), ok: z.boolean() }),
    z.object({
        kind: z.literal('canvas_request'),
        projectId: z.string(),
        commitId: z.string(),
        slideId: z.string()
    }),
    z.object({
        kind: z.literal('canvas'),
        projectId: z.string(),
        commitId: z.string(),
        slideId: z.string(),
        bytes: z.string(),
        snapshot: z.boolean()
    }),
    z.object({
        kind: z.literal('yjs'),
        name: z.string(),
        incarnation: z.string(),
        awareness: z.boolean(),
        bytes: z.string()
    }),
    z.object({
        kind: z.literal('studio'),
        source: z.string().max(57),
        payload: z.string().max(4096)
    }),
    z.object({ kind: z.literal('project_runtime'), projectId: wall, stageId: wall.optional() }),
    z.object({ kind: z.literal('binding'), wallId: wall }),
    z.object({ kind: z.literal('snapshot_request'), wallId: wall, revision }),
    address.extend({
        kind: z.literal('scene'),
        playbackOrder: z.number().int().positive().optional(),
        payload: z.string(),
        snapshot: z.boolean().optional()
    }),
    address.extend({
        kind: z.literal('motion'),
        trailer: z.string().optional(),
        bytes: z.string()
    }),
    address.extend({ kind: z.literal('overlay'), payload: z.string() }),
    /** A takeover request was stored: arm its lapse, and prompt the room with `prompt`. */
    z.object({
        kind: z.literal('takeover'),
        wallId: wall,
        requestId: z.string(),
        expiresAt: z.number().int().nonnegative(),
        prompt: z.string().optional()
    }),
    /** A takeover request ended: tell its requester, if it waits there, and the room. */
    z.object({
        kind: z.literal('takeover_result'),
        wallId: wall,
        requester: z.string(),
        approver: z.enum(['room', 'operator']),
        payload: z.string()
    }),
    /** Someone said yes: the gateway where the requester waits binds the wall. */
    z.object({ kind: z.literal('takeover_grant'), wallId: wall, requestId: z.string() }),
    z.object({ kind: z.literal('slides'), commitId: z.string(), payload: z.string() })
]);
export type Relay = z.infer<typeof relaySchema>;
export type Presence = { editors: string[]; galleries: string[] };
export interface BusHooks {
    receive: (event: Relay, from: string) => void;
    ready: (peer: string) => void;
    reconcile: () => Promise<void>;
    presence: () => Presence;
}
