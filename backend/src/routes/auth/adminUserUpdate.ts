/** Validation and stored values for an administrator's edit of a user. */
import bcrypt from "bcrypt";
import { z } from "zod";

const MAX_REQUEST_LIMIT = 1000;
const requestLimitSchema = z
    .number()
    .int()
    .min(1)
    .max(MAX_REQUEST_LIMIT)
    .nullable()
    .optional();

/** Editable user fields. A null request limit removes that limit. */
export const adminUserUpdateSchema = z.object({
    username: z
        .string()
        .min(3)
        .max(32)
        .regex(
            /^[a-zA-Z0-9_]+$/,
            "Username must be alphanumeric (underscores allowed)",
        )
        .optional(),
    email: z.string().email().optional().nullable(),
    password: z.string().min(6).max(128).optional(),
    role: z.enum(["user", "admin"]).optional(),
    requestAutoApprove: z.boolean().optional(),
    requestOpenLimit: requestLimitSchema,
    requestWeeklyLimit: requestLimitSchema,
});

type AdminUserUpdate = z.infer<typeof adminUserUpdateSchema>;

/** Album-request policy of one user, as administrators see and set it. */
export const REQUEST_POLICY_SELECT = {
    requestAutoApprove: true,
    requestOpenLimit: true,
    requestWeeklyLimit: true,
} as const;

/** User columns that an administrator's edit writes. */
export type AdminUserUpdateData = {
    username?: string;
    email?: string | null;
    passwordHash?: string;
    tokenVersion?: { increment: number };
    subsonicPassword?: null;
    role?: "user" | "admin";
} & Pick<AdminUserUpdate, keyof typeof REQUEST_POLICY_SELECT>;

/** User columns that the edit returns. */
export const adminUserSelect = {
    id: true,
    username: true,
    email: true,
    role: true,
    createdAt: true,
    ...REQUEST_POLICY_SELECT,
} as const;

function requestPolicyData(
    data: AdminUserUpdate,
): Pick<AdminUserUpdateData, keyof typeof REQUEST_POLICY_SELECT> {
    const { requestAutoApprove, requestOpenLimit, requestWeeklyLimit } = data;
    return {
        ...(requestAutoApprove === undefined ? {} : { requestAutoApprove }),
        ...(requestOpenLimit === undefined ? {} : { requestOpenLimit }),
        ...(requestWeeklyLimit === undefined ? {} : { requestWeeklyLimit }),
    };
}

/** Turn a validated edit into column values, and end sessions on a new password. */
export async function buildAdminUserUpdateData(
    data: AdminUserUpdate,
): Promise<AdminUserUpdateData> {
    const updateData: AdminUserUpdateData = requestPolicyData(data);
    if (data.username) updateData.username = data.username;
    if (data.email !== undefined) updateData.email = data.email;
    if (data.role) updateData.role = data.role;
    if (data.password) {
        updateData.passwordHash = await bcrypt.hash(data.password, 10);
        updateData.tokenVersion = { increment: 1 };
        updateData.subsonicPassword = null;
    }
    return updateData;
}
