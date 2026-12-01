/**
 * @fileoverview Database schema definitions for Shipkit using Drizzle ORM
 * @module server/db/schema
 *
 * This file defines all database tables, relationships, and enums for the Shipkit application.
 * It uses Drizzle ORM with PostgreSQL and supports multi-tenant architecture via table prefixing.
 *
 * Key entities:
 * - Authentication: users, accounts, sessions, verificationTokens
 * - Payments: plans, payments, customers, subscriptions, usage
 * - Teams: teams, teamMembers, invitations
 * - API Management: apiKeys, usage tracking
 * - Features: waitlist, analytics
 *
 * Dependencies:
 * - drizzle-orm: Type-safe ORM for database operations
 * - next-auth: Authentication adapter types
 * - @/env: Environment configuration for DB_PREFIX
 *
 * @security All user data is properly indexed and foreign key constrained
 * @performance Indexes are added for common query patterns
 */

import { relations, sql } from "drizzle-orm";
import {
  boolean,
  index,
  integer,
  pgEnum,
  pgTableCreator,
  primaryKey,
  serial,
  text,
  timestamp,
  uniqueIndex,
  varchar,
} from "drizzle-orm/pg-core";
import type { AdapterAccountType } from "next-auth/adapters";
import { env } from "@/env";

/**
 * Table creator with optional prefix support for multi-tenant deployments.
 * Prefix is determined by DB_PREFIX environment variable.
 *
 * @example
 * // With DB_PREFIX="app1", table "users" becomes "app1_users"
 * // Without DB_PREFIX, table remains "users"
 */
const createTable = pgTableCreator((name) => `${env?.DB_PREFIX ?? ""}_${name}`);

/**
 * Subscription plans table - defines pricing tiers and billing intervals
 *
 * @remarks
 * Plans are tied to payment processor variants (not products).
 * Each plan represents a specific pricing option (e.g., "Pro Monthly", "Pro Yearly").
 *
 * @see payments - Records of actual payments made
 * @see subscriptions - Active user subscriptions
 */
export const plans = createTable("plan", {
  id: serial("id").primaryKey(),
  productId: integer("productId").notNull(), // Payment processor product ID
  productName: text("productName"), // Human-readable product name
  variantId: integer("variantId").notNull().unique(), // Payment processor variant ID (CRITICAL: use this for checkout)
  name: text("name").notNull(), // Plan display name
  description: text("description"), // Plan features/description
  price: text("price").notNull(), // Price in smallest currency unit (cents)
  isUsageBased: boolean("isUsageBased").default(false), // Whether plan has usage-based pricing
  interval: text("interval"), // Billing interval: 'month', 'year', etc.
  intervalCount: integer("intervalCount"), // Number of intervals (e.g., 1 month, 3 months)
  trialInterval: text("trialInterval"), // Trial period interval
  trialIntervalCount: integer("trialIntervalCount"), // Trial period length
  sort: integer("sort"), // Display order
});
export type NewPlan = typeof plans.$inferInsert;
export type Plan = typeof plans.$inferSelect;

/**
 * Payments table - records all payment transactions
 *
 * @remarks
 * Stores both one-time and subscription payments.
 * Links to multiple payment processors (Lemon Squeezy, Stripe, Polar).
 *
 * @security PII is minimized - only essential payment data stored
 */
export const payments = createTable(
  "payment",
  {
    id: serial("id").primaryKey(),
    userId: varchar("user_id", { length: 255 }).notNull(), // User who made payment
    orderId: varchar("order_id", { length: 255 }), // Internal order ID
    processorOrderId: varchar("processor_order_id", { length: 255 }), // Payment processor's order ID
    amount: integer("amount"), // Amount in cents
    status: varchar("status", { length: 255 }).notNull(),
    processor: varchar("processor", { length: 50 }),
    productName: text("product_name"),
    isFreeProduct: boolean("is_free_product").default(false),
    metadata: text("metadata").default("{}"),
    purchasedAt: timestamp("purchased_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).$onUpdate(() => new Date()),
  },
  (payment) => ({
    // user_id is not a declared foreign key here, so a constraint sweep misses
    // it, but it is the hottest filter in this file: getUserPayments,
    // hasUserActiveSubscription, the Stripe and Polar lookups, and the admin
    // user route all filter on it.
    userIdIdx: index("payment_user_id_idx").on(payment.userId),
    // One payment row per order. Every read path in the codebase already
    // assumes this (getPaymentByOrderId, updatePaymentStatus, the refund
    // handler) -- this makes the database enforce it, which is what stops a
    // provider redelivering a webhook from crediting the same order twice.
    //
    // Keyed on order_id alone, not (processor, order_id): the two write paths
    // disagree on the processor string for the same sale ("lemonsqueezy" in
    // the webhook, "lemon-squeezy" on the checkout success page, "unknown"
    // as a fallback), so a composite key would let duplicates straight
    // through. Order IDs do not collide across processors -- Stripe prefixes
    // them (cs_/pi_/sub_), Lemon Squeezy uses integers, Polar uses UUIDs.
    //
    // Postgres treats NULLs as distinct, so legacy rows with no order_id are
    // left alone without needing a partial index predicate.
    //
    // Because this is one key space for every processor and every kind of
    // sale, "one row per order" only holds if every writer agrees on the key.
    // Two ways that broke, both fixed in LAC-4803, worth knowing before you
    // add a third writer:
    //
    //   - Use the processor's canonical id, the one read paths look up. The
    //     Lemon Squeezy importer wrote attributes.identifier while the webhook
    //     wrote the numeric order id, so one sale became two rows that the
    //     index could not see as duplicates.
    //   - Give each id sequence its own prefix. Order ids and subscription ids
    //     were both written bare, so a subscription id equal to an order id
    //     lost the ON CONFLICT race and the subscription went unrecorded while
    //     the log said it already was. Subscriptions are "sub-<id>" now.
    orderIdUnique: uniqueIndex("payment_order_id_unique_idx").on(payment.orderId),
  })
);
export type Payment = typeof payments.$inferSelect;
export type NewPayment = typeof payments.$inferInsert;

export const paymentsRelations = relations(payments, ({ one }) => ({
  user: one(users, { fields: [payments.userId], references: [users.id] }),
}));

/**
 * Customers table - one row per paying customer per payment provider.
 *
 * @remarks
 * This is deliberately *not* the `users` table and deliberately *not* the
 * `payments` table. `payments` records events; `users` records accounts on this
 * one deployment. A customer is the person who paid, tracked across every
 * Shipkit downstream that shares this database, which is why `email` is the
 * join key and `sourceApp` records which deployment saw the payment.
 *
 * Idempotency lives on (`provider`, `providerCustomerId`): a provider replaying
 * the same webhook, or sending four events for one checkout, must land one row.
 * Every provider-supplied field other than those two is nullable, because the
 * three providers disagree on what they send. Lemon Squeezy orders carry an
 * email and a product name; a Stripe `payment_intent.succeeded` may carry
 * neither.
 *
 * @see upsertCustomer in `@/server/services/payment-service` - the only writer
 */
export const customers = createTable(
  "customer",
  {
    id: serial("id").primaryKey(),
    // Stored lowercased by the service so the cross-app join is case-insensitive
    // without needing a functional index.
    email: varchar("email", { length: 255 }),
    provider: varchar("provider", { length: 50 }).notNull(),
    providerCustomerId: varchar("provider_customer_id", { length: 255 }).notNull(),
    product: text("product"),
    plan: text("plan"),
    status: varchar("status", { length: 50 }),
    // Set once, on insert. A backfill supplying an earlier date moves it back;
    // nothing moves it forward.
    firstPaidAt: timestamp("first_paid_at", { withTimezone: true }),
    // Always advances to the newest payment seen.
    lastPaidAt: timestamp("last_paid_at", { withTimezone: true }),
    sourceApp: varchar("source_app", { length: 255 }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).$onUpdate(() => new Date()),
  },
  (customer) => ({
    // The idempotency key. Index names are database-global in Postgres, so
    // every name here is prefixed with the table.
    providerCustomerIdx: uniqueIndex("customer_provider_customer_id_idx").on(
      customer.provider,
      customer.providerCustomerId
    ),
    // The cross-app join key.
    emailIdx: index("customer_email_idx").on(customer.email),
  })
);

export type Customer = typeof customers.$inferSelect;
export type NewCustomer = typeof customers.$inferInsert;

export const posts = createTable(
  "post",
  {
    id: serial("id").primaryKey(),
    name: varchar("name", { length: 256 }),
    createdById: varchar("createdById", { length: 255 })
      .notNull()
      .references(() => users.id),
    createdAt: timestamp("created_at", { withTimezone: true })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).$onUpdate(() => new Date()),
  },
  (example) => ({
    createdByIdIdx: index("createdById_idx").on(example.createdById),
    nameIndex: index("name_idx").on(example.name),
  })
);

export type NewPost = typeof posts.$inferInsert;
export type Post = typeof posts.$inferSelect;

export const users = createTable("user", {
  id: varchar("id", { length: 255 })
    .notNull()
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  name: varchar("name", { length: 255 }),
  email: varchar("email", { length: 255 }).notNull().unique(),
  // NULL means "nobody has proved they own this address", and that has to be
  // what an insert gets for free. This column used to default to
  // CURRENT_TIMESTAMP, so any writer that omitted it created a pre-verified
  // account — and `admin-service.isAdmin()` grants admin on an
  // ADMIN_EMAIL / ADMIN_DOMAINS match only when this column is set (LAC-3811).
  // No default, so the safe answer is the one you get by saying nothing.
  emailVerified: timestamp("email_verified", {
    mode: "date",
    withTimezone: true,
  }),
  // Better Auth models email verification as a boolean. Auth.js keeps the
  // timestamp above; both columns stay so either strategy can read its own.
  emailVerifiedFlag: boolean("email_verified_flag").default(false),
  image: varchar("image", { length: 255 }),
  password: varchar("password", { length: 255 }),
  githubUsername: varchar("github_username", { length: 255 }),
  role: varchar("role", { length: 50 }).default("user").notNull(),
  bio: text("bio"),
  theme: varchar("theme", { length: 20 }).default("system"),
  metadata: text("metadata"),
  vercelConnectionAttemptedAt: timestamp("vercel_connection_attempted_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true })
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).$onUpdate(() => new Date()),
});

export type NewUser = typeof users.$inferInsert;
export type User = typeof users.$inferSelect;

export const userFiles = createTable(
  "user_file",
  {
    id: serial("id").primaryKey(),
    userId: varchar("user_id", { length: 255 })
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    title: varchar("title", { length: 255 }).notNull(),
    location: text("location").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).$onUpdate(() => new Date()),
  },
  (userFile) => ({
    userIdIdx: index("user_file_user_id_idx").on(userFile.userId),
  })
);

export type UserFile = typeof userFiles.$inferSelect;
export type NewUserFile = typeof userFiles.$inferInsert;

export const userFilesRelations = relations(userFiles, ({ one }) => ({
  user: one(users, { fields: [userFiles.userId], references: [users.id] }),
}));

export const usersRelations = relations(users, ({ many, one }) => ({
  accounts: many(accounts),
  files: many(userFiles),
  teamMembers: many(teamMembers),
  projectMembers: many(projectMembers),
  temporaryLinks: many(temporaryLinks),
  credits: one(userCredits, {
    fields: [users.id],
    references: [userCredits.userId],
  }),
  creditTransactions: many(creditTransactions),
}));

export const accounts = createTable(
  "account",
  {
    userId: text("userId")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    type: text("type").$type<AdapterAccountType>().notNull(),
    provider: text("provider").notNull(),
    providerAccountId: text("providerAccountId").notNull(),
    refresh_token: text("refresh_token"),
    access_token: text("access_token"),
    expires_at: integer("expires_at"),
    token_type: text("token_type"),
    scope: text("scope"),
    id_token: text("id_token"),
    session_state: text("session_state"),
    // Better Auth columns. Nullable so existing Auth.js rows are untouched.
    // providerId/accountId/accessToken/refreshToken/idToken map onto the
    // Auth.js columns above; these are the ones Auth.js has no home for.
    id: varchar("id", { length: 255 }),
    accessTokenExpiresAt: timestamp("access_token_expires_at", { withTimezone: true }),
    refreshTokenExpiresAt: timestamp("refresh_token_expires_at", { withTimezone: true }),
    password: text("password"),
    createdAt: timestamp("created_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }),
  },
  (account) => ({
    compoundKey: primaryKey({
      columns: [account.provider, account.providerAccountId],
    }),
    userIdIdx: index("account_user_id_idx").on(account.userId),
  })
);

export const accountsRelations = relations(accounts, ({ one }) => ({
  user: one(users, { fields: [accounts.userId], references: [users.id] }),
}));

export const sessions = createTable(
  "session",
  {
    sessionToken: text("sessionToken").primaryKey(),
    userId: text("userId")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    expires: timestamp("expires", { mode: "date" }).notNull(),
    // Better Auth columns. Its `token` maps onto sessionToken and `expiresAt`
    // onto expires; the rest are nullable extras Auth.js never writes.
    id: varchar("id", { length: 255 }),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    createdAt: timestamp("created_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }),
  },
  (session) => ({
    userIdIdx: index("session_user_id_idx").on(session.userId),
  })
);

export const sessionsRelations = relations(sessions, ({ one }) => ({
  user: one(users, { fields: [sessions.userId], references: [users.id] }),
}));

export const verificationTokens = createTable(
  "verificationToken",
  {
    identifier: text("identifier").notNull(),
    token: text("token").notNull(),
    expires: timestamp("expires", { mode: "date" }).notNull(),
    // Better Auth columns. Its `value` maps onto token and `expiresAt` onto
    // expires; these are nullable extras Auth.js never writes.
    id: varchar("id", { length: 255 }),
    createdAt: timestamp("created_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }),
  },
  (verificationToken) => ({
    compositePk: primaryKey({
      columns: [verificationToken.identifier, verificationToken.token],
    }),
  })
);

export const authenticators = createTable(
  "authenticator",
  {
    credentialID: text("credentialID").notNull().unique(),
    userId: text("userId")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    providerAccountId: text("providerAccountId").notNull(),
    credentialPublicKey: text("credentialPublicKey").notNull(),
    counter: integer("counter").notNull(),
    credentialDeviceType: text("credentialDeviceType").notNull(),
    credentialBackedUp: boolean("credentialBackedUp").notNull(),
    transports: text("transports"),
  },
  (authenticator) => ({
    compositePK: primaryKey({
      columns: [authenticator.userId, authenticator.credentialID],
    }),
  })
);

/**
 * Schema for a SaaS application with teams, users, projects, and API keys.
 *
 * - Users can belong to multiple teams.
 * - Teams can have multiple projects.
 * - Projects can have multiple API keys.
 */

export const teamType = pgEnum("team_type", ["personal", "workspace"]);

export const teams = createTable("team", {
  id: varchar("id", { length: 255 })
    .notNull()
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  name: varchar("name", { length: 255 }).notNull(),
  type: teamType("type").default("workspace").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true })
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).$onUpdate(() => new Date()),
  deletedAt: timestamp("deleted_at", { withTimezone: true }),
});

export const teamsRelations = relations(teams, ({ many }) => ({
  members: many(teamMembers),
}));

export const teamMembers = createTable(
  "team_member",
  {
    id: varchar("id", { length: 255 })
      .notNull()
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    userId: varchar("user_id", { length: 255 })
      .notNull()
      .references(() => users.id),
    teamId: varchar("team_id", { length: 255 })
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    role: varchar("role", { length: 50 }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).$onUpdate(() => new Date()),
  },
  (teamMember) => ({
    userIdIdx: index("team_member_user_id_idx").on(teamMember.userId),
    teamIdIdx: index("team_member_team_id_idx").on(teamMember.teamId),
  })
);

export const teamMembersRelations = relations(teamMembers, ({ one }) => ({
  team: one(teams, { fields: [teamMembers.teamId], references: [teams.id] }),
  user: one(users, { fields: [teamMembers.userId], references: [users.id] }),
}));

export const projects = createTable(
  "project",
  {
    id: varchar("id", { length: 255 })
      .notNull()
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    name: varchar("name", { length: 255 }).notNull(),
    teamId: varchar("team_id", { length: 255 }).references(() => teams.id, {
      onDelete: "cascade",
    }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).$onUpdate(() => new Date()),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
  },
  (project) => ({
    teamIdIdx: index("project_team_id_idx").on(project.teamId),
  })
);

export const projectMembers = createTable(
  "project_member",
  {
    id: varchar("id", { length: 255 })
      .notNull()
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    projectId: varchar("project_id", { length: 255 })
      .notNull()
      .references(() => projects.id),
    userId: varchar("user_id", { length: 255 })
      .notNull()
      .references(() => users.id),
    role: varchar("role", { length: 50 }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).$onUpdate(() => new Date()),
  },
  (projectMember) => ({
    projectIdIdx: index("project_member_project_id_idx").on(projectMember.projectId),
    userIdIdx: index("project_member_user_id_idx").on(projectMember.userId),
  })
);

export const apiKeys = createTable(
  "api_key",
  {
    id: varchar("id", { length: 255 })
      .notNull()
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    key: varchar("key", { length: 255 }).notNull(),
    userId: varchar("user_id", { length: 255 })
      // .notNull()
      .references(() => users.id),
    projectId: varchar("project_id", { length: 255 }).references(() => projects.id),
    name: varchar("name", { length: 255 }).notNull(),
    description: text("description"),
    expiresAt: timestamp("expires_at"),
    lastUsedAt: timestamp("last_used_at"),
    createdAt: timestamp("created_at")
      .notNull()
      .$defaultFn(() => new Date()),
    updatedAt: timestamp("updated_at")
      .notNull()
      .$defaultFn(() => new Date()),
    deletedAt: timestamp("deleted_at"),
  },
  (apiKey) => ({
    userIdIdx: index("api_key_user_id_idx").on(apiKey.userId),
    projectIdIdx: index("api_key_project_id_idx").on(apiKey.projectId),
  })
);

// Define relations

export const teamRelations = relations(teams, ({ many }) => ({
  members: many(teamMembers),
  projects: many(projects),
}));

export const projectRelations = relations(projects, ({ many, one }) => ({
  members: many(projectMembers),
  apiKeys: many(apiKeys),
  team: one(teams, {
    fields: [projects.teamId],
    references: [teams.id],
  }),
}));

export const projectMembersRelations = relations(projectMembers, ({ one }) => ({
  project: one(projects, {
    fields: [projectMembers.projectId],
    references: [projects.id],
  }),
  user: one(users, {
    fields: [projectMembers.userId],
    references: [users.id],
  }),
}));

export const apiKeysRelations = relations(apiKeys, ({ one }) => ({
  user: one(users, {
    fields: [apiKeys.userId],
    references: [users.id],
  }),
  project: one(projects, {
    fields: [apiKeys.projectId],
    references: [projects.id],
  }),
}));

// Define the webhookEvents table for storing webhook events
export const webhookEvents = createTable("webhook_event", {
  id: serial("id").primaryKey(),
  eventName: text("event_name").notNull(),
  processed: boolean("processed").default(false),
  body: text("body").notNull(), // Store the event body as JSON string
});
export type WebhookEvent = typeof webhookEvents.$inferSelect;

export const temporaryLinks = createTable(
  "temporary_link",
  {
    id: varchar("id", { length: 255 })
      .notNull()
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    userId: varchar("user_id", { length: 255 }).references(() => users.id),
    data: text("data"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    // Set by the first successful read. A non-null value means the link is spent.
    usedAt: timestamp("used_at", { withTimezone: true }),
    type: varchar("type", { length: 50 }).notNull(), // e.g., 'download', 'invite', etc.
    metadata: text("metadata"), // Optional JSON string for additional data
  },
  (temporaryLink) => ({
    userIdIdx: index("temporary_link_user_id_idx").on(temporaryLink.userId),
  })
);

export const temporaryLinksRelations = relations(temporaryLinks, ({ one }) => ({
  user: one(users, { fields: [temporaryLinks.userId], references: [users.id] }),
}));

/**
 * Role-Based Access Control (RBAC) Schema
 *
 * - Roles can have multiple permissions
 * - Users can have multiple roles in different contexts (team/project)
 * - Permissions are granular and can be combined
 */

export const roles = createTable("role", {
  id: varchar("id", { length: 255 })
    .notNull()
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  name: varchar("name", { length: 255 }).notNull(),
  description: text("description"),
  isSystem: boolean("is_system").default(false).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true })
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).$onUpdate(() => new Date()),
});

export const permissions = createTable("permission", {
  id: varchar("id", { length: 255 })
    .notNull()
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  name: varchar("name", { length: 255 }).notNull(),
  description: text("description"),
  resource: varchar("resource", { length: 255 }).notNull(),
  action: varchar("action", { length: 255 }).notNull(),
  attributes: text("attributes"), // JSON string of additional attributes
  createdAt: timestamp("created_at", { withTimezone: true })
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
});

export const rolePermissions = createTable(
  "role_permission",
  {
    roleId: varchar("role_id", { length: 255 })
      .notNull()
      .references(() => roles.id, { onDelete: "cascade" }),
    permissionId: varchar("permission_id", { length: 255 })
      .notNull()
      .references(() => permissions.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.roleId, table.permissionId] }),
    // roleId needs no index of its own: it leads the composite primary key.
    permissionIdIdx: index("role_permission_permission_id_idx").on(table.permissionId),
  })
);

// Add relations
export const rolesRelations = relations(roles, ({ many }) => ({
  permissions: many(rolePermissions),
}));

export const permissionsRelations = relations(permissions, ({ many }) => ({
  roles: many(rolePermissions),
}));

export const rolePermissionsRelations = relations(rolePermissions, ({ one }) => ({
  role: one(roles, {
    fields: [rolePermissions.roleId],
    references: [roles.id],
  }),
  permission: one(permissions, {
    fields: [rolePermissions.permissionId],
    references: [permissions.id],
  }),
}));

// Add feedback table
export const feedback = createTable("feedback", {
  id: varchar("id", { length: 255 })
    .notNull()
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  content: text("content").notNull(),
  source: varchar("source", { length: 50 }).notNull(), // 'dialog' or 'popover'
  metadata: text("metadata").default("{}"),
  status: varchar("status", { length: 20 }).notNull().default("new"), // 'new', 'reviewed', 'archived'
  createdAt: timestamp("created_at", { withTimezone: true })
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).$onUpdate(() => new Date()),
});

// Add user credits table
export const userCredits = createTable(
  "user_credit",
  {
    id: varchar("id", { length: 255 })
      .notNull()
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    userId: varchar("user_id", { length: 255 })
      .notNull()
      .unique() // Each user has one credit balance record
      .references(() => users.id, { onDelete: "cascade" }),
    balance: integer("balance").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).$onUpdate(() => new Date()),
  },
  (table) => ({
    userIdIdx: index("user_credit_user_id_idx").on(table.userId),
  })
);

export type UserCredit = typeof userCredits.$inferSelect;
export type NewUserCredit = typeof userCredits.$inferInsert;

// Add credit transactions table
export const creditTransactions = createTable(
  "credit_transaction",
  {
    id: varchar("id", { length: 255 })
      .notNull()
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    userId: varchar("user_id", { length: 255 })
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    amount: integer("amount").notNull(), // Positive for earning, negative for spending
    type: varchar("type", { length: 50 }).notNull(), // e.g., 'purchase', 'usage', 'refund', 'bonus'
    description: text("description"),
    metadata: text("metadata"), // Optional JSON string for additional data
    createdAt: timestamp("created_at", { withTimezone: true })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
  },
  (table) => ({
    userIdIdx: index("credit_transaction_user_id_idx").on(table.userId),
    typeIdx: index("credit_transaction_type_idx").on(table.type),
  })
);

export type CreditTransaction = typeof creditTransactions.$inferSelect;
export type NewCreditTransaction = typeof creditTransactions.$inferInsert;

// Define relations for the new tables
export const userCreditsRelations = relations(userCredits, ({ one }) => ({
  user: one(users, { fields: [userCredits.userId], references: [users.id] }),
}));

export const creditTransactionsRelations = relations(creditTransactions, ({ one }) => ({
  user: one(users, {
    fields: [creditTransactions.userId],
    references: [users.id],
  }),
}));

// Waitlist Schema
export const waitlistEntries = createTable(
  "waitlist_entry",
  {
    id: serial("id").primaryKey(),
    email: varchar("email", { length: 255 }).notNull().unique(),
    name: varchar("name", { length: 255 }).notNull(),
    company: varchar("company", { length: 255 }),
    role: varchar("role", { length: 100 }),
    projectType: varchar("project_type", { length: 100 }),
    timeline: varchar("timeline", { length: 100 }),
    interests: text("interests"),
    isNotified: boolean("is_notified").default(false),
    notifiedAt: timestamp("notified_at", { withTimezone: true }),
    source: varchar("source", { length: 50 }).default("website"), // website, referral, etc.
    metadata: text("metadata").default("{}"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).$onUpdate(() => new Date()),
  },
  (waitlistEntry) => ({
    emailIdx: index("waitlist_email_idx").on(waitlistEntry.email),
    createdAtIdx: index("waitlist_created_at_idx").on(waitlistEntry.createdAt),
    isNotifiedIdx: index("waitlist_is_notified_idx").on(waitlistEntry.isNotified),
  })
);

export type WaitlistEntry = typeof waitlistEntries.$inferSelect;
export type NewWaitlistEntry = typeof waitlistEntries.$inferInsert;

/**
 * Deployments schema - Tracks user deployments to Vercel
 * Stores deployment history and metadata securely on the server
 */
export const deployments = createTable(
  "deployments",
  {
    id: text("id")
      .notNull()
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    projectName: text("project_name").notNull(),
    description: text("description"),
    githubRepoUrl: text("github_repo_url"),
    githubRepoName: text("github_repo_name"),
    vercelProjectId: text("vercel_project_id"),
    vercelProjectUrl: text("vercel_project_url"),
    vercelDeploymentId: text("vercel_deployment_id"),
    vercelDeploymentUrl: text("vercel_deployment_url"),
    status: text("status", {
      enum: ["deploying", "completed", "failed", "timeout"],
    })
      .notNull()
      .default("deploying"),
    error: text("error"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .default(sql`CURRENT_TIMESTAMP`)
      .notNull(),
  },
  (deployment) => ({
    userIdIdx: index("deployment_user_id_idx").on(deployment.userId),
    statusIdx: index("deployment_status_idx").on(deployment.status),
    createdAtIdx: index("deployment_created_at_idx").on(deployment.createdAt),
  })
);

export type Deployment = typeof deployments.$inferSelect;
export type NewDeployment = typeof deployments.$inferInsert;

// Define relations for deployments
export const deploymentsRelations = relations(deployments, ({ one }) => ({
  user: one(users, { fields: [deployments.userId], references: [users.id] }),
}));
