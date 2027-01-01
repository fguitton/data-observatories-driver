import {
    ArrowClockwiseIcon,
    ArrowsCounterClockwiseIcon,
    ArrowsInIcon,
    ArrowsOutSimpleIcon,
    InfoIcon,
    KeyboardIcon,
    SignInIcon,
    SignOutIcon,
    UserIcon
} from '@phosphor-icons/react';
import { useAuth } from '@repo/auth/tanstack/hooks';
import { ConfirmDialog } from '@repo/ui/components/confirm-dialog';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuGroup,
    DropdownMenuItem,
    DropdownMenuLabel,
    DropdownMenuSeparator,
    DropdownMenuTrigger
} from '@repo/ui/components/dropdown-menu';
import { Logo } from '@repo/ui/components/logo';
import { Switch } from '@repo/ui/components/switch';
import { useLocation, useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import { toast } from 'sonner';

import { initials } from '~/components/GlobalBar';
import { refreshPage, useFullscreen, useOnScreenKeyboard } from '~/components/KioskTools';
import { GalleryEngine } from '~/lib/galleryEngine';
import { useGalleryStore } from '~/lib/galleryStore';
import { signInPath } from '~/lib/returnTo';
import { useSignOut } from '~/lib/signOut';

import { useLongPress } from './useLongPress';

/**
 * The Gallery's room header (decision 81): the logo, the wall's name and, when someone is signed
 * in, their avatar. Long-pressing the wall name opens the device menu with the kiosk tools
 * (decision 75), *Reload display screens* for this Gallery's own wall (decision 94), About this screen,
 * and sign-in or sign-out (which asks first, decision 74).
 */
export function GalleryRoomHeader({
    wallName,
    onAbout
}: {
    wallName: string | null;
    onAbout: () => void;
}) {
    const { user } = useAuth();
    const navigate = useNavigate();
    const here = useLocation({ select: (location) => location.href });
    const isEnrolledDevice = useGalleryStore((s) => s.isEnrolledDevice);
    const wallId = useGalleryStore((s) => s.wallId);
    // The server reloads only the wall this Gallery is bound to; a wall-less Gallery has none.
    const mayRefresh = Boolean(wallId) && (isEnrolledDevice || user?.role === 'admin');
    const refreshScreens = () => {
        if (!wallId) return;
        try {
            GalleryEngine.getInstance().refreshScreens(wallId);
            toast.message('Refreshing the screens of ' + (wallName ?? 'this display'));
        } catch {
            toast.error('Couldn’t reload the screens. Try again.');
        }
    };
    const [menuOpen, setMenuOpen] = useState(false);
    const [confirmingSignOut, setConfirmingSignOut] = useState(false);
    const [isFullscreen, toggleFullscreen] = useFullscreen();
    const [showKeyboard, toggleKeyboard] = useOnScreenKeyboard();
    const { pending, signOut } = useSignOut();
    const longPress = useLongPress(() => setMenuOpen(true));
    const name = user ? user.name?.trim() || user.email : null;

    return (
        <header className="flex h-bar-room shrink-0 items-center gap-4 px-gutter">
            <Logo className="h-6 max-sm:hidden" />
            <Logo symbol className="h-6 sm:hidden" />
            <span aria-hidden className="h-5 w-px bg-line-2" />
            <DropdownMenu
                open={menuOpen}
                onOpenChange={(next, details) => {
                    // A tap on the wall name does nothing; the menu opens on a long press.
                    if (next && details.reason === 'trigger-press') return;
                    setMenuOpen(next);
                }}
            >
                <DropdownMenuTrigger
                    render={
                        <button
                            type="button"
                            aria-label={`${wallName ?? 'This display'}. Press and hold for the screen menu`}
                            className="flex h-touch min-w-0 touch-none items-center gap-3 rounded-ctl px-2 text-body font-medium text-text select-none [-webkit-touch-callout:none]"
                            onKeyDown={(event) => {
                                // A tap does nothing, but Enter and Space open it from the keyboard.
                                if (
                                    event.key === 'Enter' ||
                                    event.key === ' ' ||
                                    event.key === 'ContextMenu' ||
                                    (event.shiftKey && event.key === 'F10')
                                ) {
                                    event.preventDefault();
                                    setMenuOpen(true);
                                }
                            }}
                            {...longPress}
                        />
                    }
                >
                    <span className="truncate">{wallName ?? 'Gallery'}</span>
                </DropdownMenuTrigger>
                <DropdownMenuContent className="w-80">
                    <DropdownMenuGroup>
                        <DropdownMenuLabel className="flex items-center gap-3 py-2">
                            <span className="grid size-9 shrink-0 place-items-center rounded-full border border-line-2 bg-hover text-ui font-semibold text-text-2">
                                {name ? initials(name) : <UserIcon className="size-4" />}
                            </span>
                            <span className="flex min-w-0 flex-col">
                                <span className="truncate font-semibold text-text">
                                    {name ?? 'Not signed in'}
                                </span>
                                <span className="truncate">
                                    {user && name !== user.email
                                        ? user.email
                                        : isEnrolledDevice
                                          ? 'Set up as this display’s Gallery'
                                          : 'Not set up as a display’s Gallery'}
                                </span>
                            </span>
                        </DropdownMenuLabel>
                    </DropdownMenuGroup>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem className="h-touch" onClick={() => void toggleFullscreen()}>
                        {isFullscreen ? <ArrowsInIcon /> : <ArrowsOutSimpleIcon />}
                        {isFullscreen ? 'Exit full screen' : 'Full screen'}
                    </DropdownMenuItem>
                    <DropdownMenuItem className="h-touch" onClick={refreshPage}>
                        <ArrowClockwiseIcon />
                        Refresh page
                    </DropdownMenuItem>
                    {mayRefresh ? (
                        <DropdownMenuItem className="h-touch" onClick={refreshScreens}>
                            <ArrowsCounterClockwiseIcon />
                            <span className="flex flex-1 flex-col">
                                <span>Reload display screens</span>
                                <span className="text-xs text-text-3">
                                    Reloads every screen of {wallName ?? 'this display'}
                                </span>
                            </span>
                        </DropdownMenuItem>
                    ) : null}
                    <DropdownMenuItem
                        className="h-touch"
                        closeOnClick={false}
                        onClick={() => toggleKeyboard()}
                    >
                        <KeyboardIcon />
                        <span className="flex flex-1 flex-col">
                            <span>On-screen keyboard</span>
                            <span className="text-xs text-text-3">Turns on with touch</span>
                        </span>
                        <Switch
                            checked={showKeyboard}
                            tabIndex={-1}
                            aria-hidden
                            className="pointer-events-none"
                        />
                    </DropdownMenuItem>
                    <DropdownMenuItem className="h-touch" onClick={onAbout}>
                        <InfoIcon />
                        About this screen
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    {user ? (
                        <DropdownMenuItem
                            className="h-touch"
                            onClick={() => setConfirmingSignOut(true)}
                        >
                            <SignOutIcon />
                            Sign out
                        </DropdownMenuItem>
                    ) : (
                        <DropdownMenuItem
                            className="h-touch"
                            // Back to this very screen, wall and all, once signed in.
                            onClick={() => void navigate({ href: signInPath(here) })}
                        >
                            <SignInIcon />
                            Sign in
                        </DropdownMenuItem>
                    )}
                </DropdownMenuContent>
            </DropdownMenu>
            <span className="flex-1" />
            {user && name ? (
                <span className="grid size-touch place-items-center">
                    <svg
                        viewBox="0 0 36 36"
                        role="img"
                        aria-label={`Signed in as ${name}`}
                        className="col-start-1 row-start-1 size-9"
                    >
                        <circle cx="18" cy="18" r="17.5" className="fill-hover stroke-line-2" />
                    </svg>
                    <span
                        aria-hidden
                        className="col-start-1 row-start-1 text-ui font-semibold text-text-2"
                    >
                        {initials(name)}
                    </span>
                </span>
            ) : null}
            {user ? (
                <ConfirmDialog
                    open={confirmingSignOut}
                    onOpenChange={setConfirmingSignOut}
                    title="Sign out?"
                    description={`You are signed in as ${user.email}.${isEnrolledDevice ? ' This screen stays set up as the display’s Gallery.' : ''}`}
                    confirmLabel="Sign out"
                    pendingLabel="Signing out…"
                    pending={pending}
                    onConfirm={() => void signOut().then(() => setConfirmingSignOut(false))}
                />
            ) : null}
        </header>
    );
}
