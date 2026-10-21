"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import type { z } from "zod";
import { Button } from "@/components/ui/button";
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { forgotPasswordSchema } from "@/lib/schemas/auth";
import { getSchemaDefaults } from "@/lib/utils/get-schema-defaults";
import { normalizeActionResult } from "@/lib/utils/server-action-result";
import { forgotPasswordAction } from "@/server/actions/auth";

type ForgotPasswordFormValues = z.infer<typeof forgotPasswordSchema>;

export function ForgotPasswordForm() {
  const form = useForm<ForgotPasswordFormValues>({
    resolver: zodResolver(forgotPasswordSchema),
    defaultValues: getSchemaDefaults<typeof forgotPasswordSchema>(forgotPasswordSchema),
  });

  async function onSubmit(values: ForgotPasswordFormValues) {
    try {
      // The action is a zsa action, so this resolves to a [data, error] tuple.
      // Normalizing keeps every shape, including `[{ok:false}, null]`, on a
      // branch the user can see (LAC-5169).
      const outcome = normalizeActionResult(await forgotPasswordAction(values));

      if (outcome.ok) {
        toast.success("Email sent", {
          description: "Please check your email for a link to reset your password.",
        });
        form.reset();
      } else {
        toast.error("Error sending password reset email", {
          description: outcome.error ?? "Please try again.",
        });
      }
    } catch (_error) {
      toast.error("Error sending password reset email", {
        description: "Please try again.",
      });
    }
  }

  return (
    <Form {...form}>
      <form onSubmit={form.handleSubmit(onSubmit)} className="flex flex-col gap-sm">
        <FormField
          control={form.control}
          name="email"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Email</FormLabel>
              <FormControl>
                <Input placeholder="m@example.com" {...field} />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        <Button className="self-end" type="submit" disabled={form.formState.isSubmitting}>
          {form.formState.isSubmitting ? "Sending..." : "Submit"}
        </Button>
      </form>
    </Form>
  );
}
