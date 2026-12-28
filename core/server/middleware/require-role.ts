import type { NextFunction, Request, Response } from "express";
import { hasAdminAccount } from "./auth-context.ts";

/**
 * Users holding the application role, plus admins and the service role. Tokens
 * minted for service users carry no trex_role, so a stored admin counts too.
 * Runs after authContext.
 */
export function requireRole(role: string, isAdmin: (userId: string) => Promise<boolean> = hasAdminAccount) {
  return async (req: Request, res: Response, next: NextFunction) => {
    // deno-lint-ignore no-explicit-any
    const { pgSettings = {}, applicationRoles = [] } = req as any;
    if (pgSettings["app.user_role"] === "admin") return next();
    const userId = pgSettings["app.user_id"];
    if (!userId) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    if (applicationRoles.includes(role) || await isAdmin(userId)) return next();
    res.status(403).json({
      error: "forbidden",
      error_description: `This feature requires the "${role}" role`,
      required_role: role,
    });
  };
}
