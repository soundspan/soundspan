/** Pure form state for an administrator's edit of a user. */
import type { User } from "./types";

const MIN_PASSWORD_LENGTH = 6;
const MAX_REQUEST_LIMIT = 1000;

/** Field values of the edit window. Limits stay text until they are saved. */
export interface EditUserForm {
    username: string;
    email: string;
    password: string;
    role: User["role"];
    requestAutoApprove: boolean;
    requestOpenLimit: string;
    requestWeeklyLimit: string;
}

/** Fields that the update endpoint accepts. A null limit removes the limit. */
export type EditUserChanges = Partial<
    Pick<
        User,
        | "username"
        | "role"
        | "requestAutoApprove"
        | "requestOpenLimit"
        | "requestWeeklyLimit"
    > & { email: string; password: string }
>;

/** Form values that show the user as stored. */
export function editUserForm(user: User): EditUserForm {
    return {
        username: user.username,
        email: user.email || "",
        password: "",
        role: user.role,
        requestAutoApprove: user.requestAutoApprove,
        requestOpenLimit: user.requestOpenLimit?.toString() ?? "",
        requestWeeklyLimit: user.requestWeeklyLimit?.toString() ?? "",
    };
}

function parseLimit(text: string): number | null {
    const trimmed = text.trim();
    if (!trimmed) return null;
    const limit = Number(trimmed);
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_REQUEST_LIMIT) {
        throw new Error(`Limits must be 1 to ${MAX_REQUEST_LIMIT}, or empty`);
    }
    return limit;
}

function accountChanges(user: User, form: EditUserForm): EditUserChanges {
    const username = form.username.trim();
    const email = form.email.trim();
    return {
        ...(username && username !== user.username ? { username } : {}),
        ...(email !== (user.email || "") ? { email } : {}),
        ...(form.password ? { password: form.password } : {}),
        ...(form.role !== user.role ? { role: form.role } : {}),
    };
}

function requestPolicyChanges(user: User, form: EditUserForm): EditUserChanges {
    const { requestAutoApprove } = form;
    const requestOpenLimit = parseLimit(form.requestOpenLimit);
    const requestWeeklyLimit = parseLimit(form.requestWeeklyLimit);
    return {
        ...(requestAutoApprove !== user.requestAutoApprove
            ? { requestAutoApprove }
            : {}),
        ...(requestOpenLimit !== user.requestOpenLimit
            ? { requestOpenLimit }
            : {}),
        ...(requestWeeklyLimit !== user.requestWeeklyLimit
            ? { requestWeeklyLimit }
            : {}),
    };
}

/**
 * The fields that differ from the stored user. Throws an error with a message
 * for the admin when the form cannot be saved.
 */
export function editUserChanges(
    user: User,
    form: EditUserForm,
    includeRequestPolicy: boolean,
): EditUserChanges {
    if (form.password && form.password.length < MIN_PASSWORD_LENGTH) {
        throw new Error(`Password must be ${MIN_PASSWORD_LENGTH}+ chars`);
    }
    const changes = {
        ...accountChanges(user, form),
        ...(includeRequestPolicy ? requestPolicyChanges(user, form) : {}),
    };
    if (Object.keys(changes).length === 0) throw new Error("No changes");
    return changes;
}
