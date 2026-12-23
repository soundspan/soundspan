"use client";

import { Button } from "@/components/ui/Button";
import { Modal } from "@/components/ui/Modal";
import type { SignOutChoice } from "../deviceLibraryContext";

/** Asks about saved music before a sign-out. */
export function SignOutDialog({
    isOpen,
    onChoose,
}: {
    isOpen: boolean;
    onChoose: (choice: SignOutChoice) => void;
}) {
    return (
        <Modal
            isOpen={isOpen}
            onClose={() => onChoose(null)}
            title="Music on this device"
            footer={
                <div className="flex w-full flex-col gap-2">
                    <Button
                        variant="primary"
                        className="min-h-10"
                        onClick={() => onChoose("remove")}
                    >
                        Remove from this device
                    </Button>
                    <Button
                        className="min-h-10"
                        onClick={() => onChoose("keep")}
                    >
                        Keep for my next sign-in
                    </Button>
                </div>
            }
        >
            <p className="text-sm text-gray-400">
                This device has saved music from your account. Remove it if
                other people use this device. Music that you keep stays locked
                until you sign in again. The browser does not encrypt it.
            </p>
        </Modal>
    );
}
