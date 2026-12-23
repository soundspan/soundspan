"use client";

import { Button } from "@/components/ui/Button";
import { Modal } from "@/components/ui/Modal";
import type { SignOutChoice, SignOutQuestion } from "../deviceLibraryContext";

const MESSAGES: Record<SignOutQuestion, string> = {
    music: "This device has saved music from your account. Remove it if other people use this device. Music that you keep stays locked until you sign in again. The browser does not encrypt it.",
    unknown:
        "This browser could not check whether this device has saved music from your account. Remove it if other people use this device. Music that you keep stays locked until you sign in again. The browser does not encrypt it.",
};

const ACTIONS = {
    remove: { choice: "remove", label: "Remove from this device" },
    keep: { choice: "keep", label: "Keep for my next sign-in" },
} as const;

/** Asks about saved music before a sign-out. Null keeps the dialog closed. */
export function SignOutDialog({
    question,
    onChoose,
}: {
    question: SignOutQuestion | null;
    onChoose: (choice: SignOutChoice) => void;
}) {
    // Without knowing the contents, the suggestion must not delete anything.
    const [first, second] =
        question === "unknown"
            ? [ACTIONS.keep, ACTIONS.remove]
            : [ACTIONS.remove, ACTIONS.keep];
    return (
        <Modal
            isOpen={question !== null}
            onClose={() => onChoose(null)}
            title="Music on this device"
            footer={
                <div className="flex w-full flex-col gap-2">
                    <Button
                        variant="primary"
                        className="min-h-10"
                        onClick={() => onChoose(first.choice)}
                    >
                        {first.label}
                    </Button>
                    <Button
                        className="min-h-10"
                        onClick={() => onChoose(second.choice)}
                    >
                        {second.label}
                    </Button>
                </div>
            }
        >
            <p className="text-sm text-gray-400">
                {question && MESSAGES[question]}
            </p>
        </Modal>
    );
}
