import { CheckIcon } from '@phosphor-icons/react';
import { Button } from '@repo/ui/components/button';
import { DateDisplay } from '@repo/ui/components/date-display';
import {
    Dialog,
    DialogBody,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle
} from '@repo/ui/components/dialog';
import { Field } from '@repo/ui/components/field';
import { Input } from '@repo/ui/components/input';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { toast } from 'sonner';

import { REPORT_REFERENCE_LENGTH } from '~/lib/screenReport';
import { $adminReportScreen } from '~/server/admin.fns';

import type { Position } from './screens';

export type ScreenReport = {
    reference: string | null;
    by: { email: string; name: string | null };
    at: number;
};

/** Who reported a screen to the facility team, when, and their reference (OPS-28). */
export function ReportedLine({ report }: { report: ScreenReport }) {
    return (
        <p className="text-text-2">
            Reported to the facility team by {report.by.name || report.by.email},{' '}
            <DateDisplay value={report.at} />.
            {report.reference ? ` Reference ${report.reference}.` : null}
        </p>
    );
}

/**
 * Mark as reported (OPS-28): records that someone told the facility team about a screen that is
 * not connected, with their reference. Vizzy sends nothing. The report ends when the screen
 * connects again.
 */
export function ReportScreen({
    wallId,
    screen,
    number,
    reported
}: {
    wallId: string;
    screen: Position;
    number: number;
    reported: boolean;
}) {
    const id = useId();
    const queryClient = useQueryClient();
    const [open, setOpen] = useState(false);
    const [reference, setReference] = useState('');
    const report = useMutation({
        mutationFn: () =>
            $adminReportScreen({
                data: { wallId, node: screen, reference: reference.trim() || null }
            }),
        onSuccess: () => {
            void queryClient.invalidateQueries({ queryKey: ['admin', 'walls'] });
            toast.success(`Screen ${number} marked as reported`);
            setOpen(false);
            setReference('');
        },
        onError: (e: Error) => toast.error(e.message || 'Couldn’t mark it as reported. Try again.')
    });
    return (
        <>
            <Button variant={reported ? 'outline' : 'default'} onClick={() => setOpen(true)}>
                <CheckIcon />
                {reported ? 'Report again' : 'Mark as reported'}
            </Button>
            <Dialog open={open} onOpenChange={setOpen}>
                <DialogContent size="sm">
                    <DialogHeader>
                        <DialogTitle>Mark screen {number} as reported</DialogTitle>
                    </DialogHeader>
                    <form
                        className="contents"
                        onSubmit={(event) => {
                            event.preventDefault();
                            report.mutate();
                        }}
                    >
                        <DialogBody>
                            <DialogDescription>
                                Records that you told the facility team. Vizzy sends nothing. The
                                report ends when the screen connects again.
                            </DialogDescription>
                            <Field
                                id={`${id}-reference`}
                                label="Reference"
                                optional
                                help="The facility team’s ticket number, if they gave you one."
                            >
                                <Input
                                    id={`${id}-reference`}
                                    autoComplete="off"
                                    maxLength={REPORT_REFERENCE_LENGTH}
                                    placeholder="FM-20418"
                                    value={reference}
                                    onChange={(e) => setReference(e.target.value)}
                                />
                            </Field>
                        </DialogBody>
                        <DialogFooter>
                            <Button type="button" variant="outline" onClick={() => setOpen(false)}>
                                Cancel
                            </Button>
                            <Button type="submit" disabled={report.isPending}>
                                Mark as reported
                            </Button>
                        </DialogFooter>
                    </form>
                </DialogContent>
            </Dialog>
        </>
    );
}
