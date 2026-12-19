import { UserPlusIcon } from '@phosphor-icons/react';
import { Button } from '@repo/ui/components/button';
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

import { $operatorAddPerson } from '~/server/admin.fns';

/**
 * Add a person (decision 111): someone whose address is not on an allowed domain signs in only
 * once an operator or administrator adds them here. They get a User account.
 */
export function AddPerson() {
    const id = useId();
    const queryClient = useQueryClient();
    const [open, setOpen] = useState(false);
    const [email, setEmail] = useState('');
    const add = useMutation({
        mutationFn: () => $operatorAddPerson({ data: { email: email.trim() } }),
        onSuccess: (person) => {
            void queryClient.invalidateQueries({ queryKey: ['admin', 'users'] });
            void queryClient.invalidateQueries({ queryKey: ['operations', 'people'] });
            toast.success(`${person.email} can sign in now`);
            setOpen(false);
            setEmail('');
        },
        onError: (e: Error) => toast.error(e.message || 'Couldn’t add this person. Try again.')
    });
    return (
        <>
            <Button onClick={() => setOpen(true)}>
                <UserPlusIcon />
                Add a person
            </Button>
            <Dialog open={open} onOpenChange={setOpen}>
                <DialogContent size="sm">
                    <DialogHeader>
                        <DialogTitle>Add a person</DialogTitle>
                    </DialogHeader>
                    <form
                        className="contents"
                        onSubmit={(event) => {
                            event.preventDefault();
                            add.mutate();
                        }}
                    >
                        <DialogBody>
                            <DialogDescription>
                                For someone whose address is not on an allowed domain. They sign in
                                with a code sent to this address, as a User.
                            </DialogDescription>
                            <Field id={`${id}-email`} label="Email">
                                <Input
                                    id={`${id}-email`}
                                    type="email"
                                    required
                                    autoComplete="off"
                                    placeholder="name@example.org"
                                    value={email}
                                    onChange={(e) => setEmail(e.target.value)}
                                />
                            </Field>
                        </DialogBody>
                        <DialogFooter>
                            <Button type="button" variant="outline" onClick={() => setOpen(false)}>
                                Cancel
                            </Button>
                            <Button type="submit" disabled={!email.trim() || add.isPending}>
                                Add
                            </Button>
                        </DialogFooter>
                    </form>
                </DialogContent>
            </Dialog>
        </>
    );
}
