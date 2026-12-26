"use client";

import { type ReactNode, useEffect, useState } from "react";
import { InlineStatus, type StatusType } from "@/components/ui/InlineStatus";
import { Modal } from "@/components/ui/Modal";
import { useRequestsFeature } from "@/hooks/useMusicRequests";
import { api } from "@/lib/api";
import {
    editUserChanges,
    type EditUserForm,
    editUserForm,
} from "../../editUserForm";
import type { User } from "../../types";
import {
    SettingsInput,
    SettingsRow,
    SettingsSelect,
    SettingsToggle,
} from "../ui";

const CLOSE_AFTER_SAVE_MS = 1000;

interface EditUserModalProps {
    user: User;
    /** Must keep its identity, because a finished save closes after a delay. */
    onClose: () => void;
    onSaved: () => void;
}

interface FieldsProps {
    user: User;
    form: EditUserForm;
    onChange: (values: Partial<EditUserForm>) => void;
}

function Field(props: { id: string; label: string; children: ReactNode }) {
    return (
        <div>
            <label
                htmlFor={props.id}
                className="block text-sm font-medium text-white/90 mb-1.5"
            >
                {props.label}
            </label>
            {props.children}
        </div>
    );
}

function RoleField({ user, form, onChange }: FieldsProps) {
    return (
        <Field id="edit-user-role" label="Role">
            <SettingsSelect
                id="edit-user-role"
                value={form.role}
                onChange={(role) => onChange({ role: role as User["role"] })}
                options={[
                    { value: "user", label: "User" },
                    { value: "admin", label: "Admin" },
                ]}
            />
            {user.linkedProviders.length > 0 && (
                <p className="mt-1.5 text-xs text-gray-400">
                    OIDC role management (if enabled) will overwrite manual role
                    changes at this user&apos;s next SSO login.
                </p>
            )}
        </Field>
    );
}

function AccountFields({ user, form, onChange }: FieldsProps) {
    return (
        <>
            <Field id="edit-user-username" label="Username">
                <SettingsInput
                    id="edit-user-username"
                    value={form.username}
                    onChange={(username) => onChange({ username })}
                    placeholder="Username"
                />
            </Field>
            <Field id="edit-user-email" label="Email">
                <SettingsInput
                    id="edit-user-email"
                    type="email"
                    value={form.email}
                    onChange={(email) => onChange({ email })}
                    placeholder="user@example.com"
                />
            </Field>
            <Field
                id="edit-user-password"
                label={
                    user.hasPassword
                        ? "New Password"
                        : "Set password (enables local login)"
                }
            >
                <SettingsInput
                    id="edit-user-password"
                    type="password"
                    value={form.password}
                    onChange={(password) => onChange({ password })}
                    placeholder={
                        user.hasPassword
                            ? "Leave blank to keep current"
                            : "Leave blank to remain SSO-only"
                    }
                />
            </Field>
        </>
    );
}

/** Whether this user's album requests skip the review, and how many fit. */
function RequestPolicyFields({ form, onChange }: Omit<FieldsProps, "user">) {
    return (
        <fieldset className="border-t border-white/10 pt-3">
            <legend className="sr-only">Music requests</legend>
            <SettingsRow
                htmlFor="edit-user-auto-approve"
                label="Approve requests automatically"
                description="Album requests start downloading without a review."
            >
                <SettingsToggle
                    id="edit-user-auto-approve"
                    checked={form.requestAutoApprove}
                    onChange={(requestAutoApprove) =>
                        onChange({ requestAutoApprove })
                    }
                />
            </SettingsRow>
            <SettingsRow
                htmlFor="edit-user-open-limit"
                label="Open requests"
                description="Most albums this user can wait for at once."
            >
                <SettingsInput
                    id="edit-user-open-limit"
                    className="w-28"
                    value={form.requestOpenLimit}
                    onChange={(requestOpenLimit) =>
                        onChange({ requestOpenLimit })
                    }
                    placeholder="No limit"
                />
            </SettingsRow>
            <SettingsRow
                htmlFor="edit-user-weekly-limit"
                label="Requests in 7 days"
                description="Replaces the daily request limit for this user."
            >
                <SettingsInput
                    id="edit-user-weekly-limit"
                    className="w-28"
                    value={form.requestWeeklyLimit}
                    onChange={(requestWeeklyLimit) =>
                        onChange({ requestWeeklyLimit })
                    }
                    placeholder="Daily limit"
                />
            </SettingsRow>
        </fieldset>
    );
}

/** Save the changed fields, and close shortly after a success. */
function useSaveUser({ user, onClose, onSaved }: EditUserModalProps) {
    const [status, setStatus] = useState<StatusType>("idle");
    const [message, setMessage] = useState("");
    const [isDone, setIsDone] = useState(false);
    useEffect(() => {
        if (!isDone) return;
        const timer = setTimeout(onClose, CLOSE_AFTER_SAVE_MS);
        return () => clearTimeout(timer);
    }, [isDone, onClose]);
    const save = async (form: EditUserForm, includeRequestPolicy: boolean) => {
        try {
            const changes = editUserChanges(user, form, includeRequestPolicy);
            setStatus("loading");
            await api.patch(`/auth/users/${user.id}`, changes);
            setStatus("success");
            setMessage("Saved");
            setIsDone(true);
            onSaved();
        } catch (error: unknown) {
            setStatus("error");
            setMessage(error instanceof Error ? error.message : "Failed");
        }
    };
    return {
        status,
        message,
        save,
        isBusy: isDone || status === "loading",
        clearStatus: () => setStatus("idle"),
    };
}

/** Edit one user's account, role and album-request policy. */
export function EditUserModal(props: EditUserModalProps) {
    const { user, onClose } = props;
    const [form, setForm] = useState(() => editUserForm(user));
    const { status, message, save, isBusy, clearStatus } = useSaveUser(props);
    const { enabled: requestsEnabled } = useRequestsFeature();
    // Admins download directly, so a request policy means nothing for them.
    const hasRequestPolicy = requestsEnabled && form.role === "user";
    const change = (values: Partial<EditUserForm>) =>
        setForm((current) => ({ ...current, ...values }));
    const fields = { user, form, onChange: change };

    return (
        <Modal
            isOpen
            onClose={onClose}
            title={`Edit User — ${user.username}`}
            className="max-h-[calc(100dvh-2rem)] overflow-y-auto"
        >
            <div className="space-y-4">
                <RoleField {...fields} />
                <AccountFields {...fields} />
                {hasRequestPolicy && (
                    <RequestPolicyFields form={form} onChange={change} />
                )}
                <div className="flex gap-2 justify-end items-center">
                    <InlineStatus
                        status={status}
                        message={message}
                        onClear={clearStatus}
                    />
                    <button
                        onClick={onClose}
                        className="px-4 py-2 text-sm text-gray-400 hover:text-white"
                    >
                        Cancel
                    </button>
                    <button
                        onClick={() => void save(form, hasRequestPolicy)}
                        disabled={isBusy}
                        className="px-4 py-2 text-sm bg-white text-black font-medium rounded-full
                            hover:scale-105 disabled:opacity-50 disabled:cursor-not-allowed transition-transform"
                    >
                        {status === "loading" ? "Saving..." : "Save Changes"}
                    </button>
                </div>
            </div>
        </Modal>
    );
}
