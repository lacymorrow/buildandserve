"use client";

import { DiscordLogoIcon, GitHubLogoIcon, TwitterLogoIcon } from "@radix-ui/react-icons";
import { IconBrandBitbucket, IconBrandGitlab } from "@tabler/icons-react";
import { cva } from "class-variance-authority";
import { ChevronsUpDownIcon } from "lucide-react";
import { useSearchParams } from "next/navigation";
import { useState } from "react";
import { toast } from "sonner";
import { Icons } from "@/components/assets/icons";
import { Divider } from "@/components/primitives/divider";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { SEARCH_PARAM_KEYS } from "@/config/search-param-keys";
import { env } from "@/env";
import { getEnabledOAuthProviders, isGuestOnlyAuthMode } from "@/lib/auth/auth-ui-availability";
import { cn } from "@/lib/utils";
import { signInWithOAuthAction } from "@/server/actions/auth";
import { MagicLinkForm } from "./magic-link-form";

const oauthButtonVariants = cva("flex items-center justify-center gap-sm", {
  variants: {
    variant: {
      default: "w-full",
      icons: "w-auto p-2",
    },
  },
  defaultVariants: {
    variant: "default",
  },
});

interface OAuthButtonsProps {
  variant?: "default" | "icons";
  className?: string;
  collapsible?: boolean;
}

function MagicLinkContent() {
  return (
    <div className="space-y-4 pt-4">
      <Divider text="Get a magic link" />
      <MagicLinkForm />
    </div>
  );
}

export function OAuthButtons({
  variant = "default",
  className,
  collapsible = false,
}: OAuthButtonsProps) {
  // Redirect back to the page that the user was on before signing in
  const searchParams = useSearchParams();
  const nextUrl = searchParams?.get(SEARCH_PARAM_KEYS.nextUrl);
  const options = nextUrl ? { redirectTo: nextUrl } : {};
  const [currentVariant, setCurrentVariant] = useState<"default" | "icons">(variant);

  const handleSignIn = async (providerId: string) => {
    try {
      await signInWithOAuthAction({ providerId, options });
    } catch (error) {
      /*
       * The action throws when the provider's feature is off, and the button
       * list is built at build time, so a provider disabled since then still
       * renders one. Without this the throw is an unhandled rejection and the
       * click does nothing visible. Same shape as `magic-link-form`, which
       * calls this action and already catches; a redirecting sign-in navigates
       * rather than rejecting, so it does not land here.
       */
      console.error("Sign-in failed:", error);
      toast.error("Sign-in unavailable", {
        description: "This sign-in method is not available right now.",
      });
    }
  };

  const toggleVariant = () => {
    setCurrentVariant(currentVariant === "default" ? "icons" : "default");
  };

  /**
   * Guest-only mode owns the whole card, so there is nothing to put buttons
   * beside. Both the mode check and the provider list come from
   * `auth-ui-availability` so the sign-in pages gate on exactly what renders
   * here.
   */
  const oauthProviders = getEnabledOAuthProviders();

  if (isGuestOnlyAuthMode()) {
    return null;
  }

  return (
    <>
      <div
        className={cn(
          "relative flex w-full items-center gap-xs",
          currentVariant === "icons" ? "flex-row justify-center" : "flex-col items-stretch",
          className
        )}
      >
        {collapsible && oauthProviders.length > 3 && (
          <div
            className={cn(
              "flex items-center justify-center",
              currentVariant === "icons" ? "order-last" : "absolute top-[2px] right-1"
            )}
          >
            <Button variant="ghost" size="sm" onClick={toggleVariant} className="text-xs">
              <ChevronsUpDownIcon className="h-4 w-4" />
            </Button>
          </div>
        )}

        {oauthProviders.map((provider) => {
          const { id, name } = provider;

          const button = (
            <Button
              variant={"outline"}
              type="submit"
              className={oauthButtonVariants({ variant: currentVariant })}
            >
              {currentVariant === "default" && <span>Sign in with {name}</span>}
              {id === "google" && <Icons.google className="h-4 w-4" />}
              {id === "twitter" && <TwitterLogoIcon className="h-4 w-4" />}
              {id === "discord" && <DiscordLogoIcon className="h-4 w-4" />}
              {id === "github" && <GitHubLogoIcon className="h-4 w-4" />}
              {id === "gitlab" && <IconBrandGitlab className="h-4 w-4" />}
              {id === "bitbucket" && <IconBrandBitbucket className="h-4 w-4" />}
            </Button>
          );

          return (
            <form key={id} action={() => handleSignIn(id)}>
              {currentVariant === "icons" ? (
                <Tooltip>
                  <TooltipTrigger asChild>{button}</TooltipTrigger>
                  <TooltipContent>
                    <p>Sign in with {name}</p>
                  </TooltipContent>
                </Tooltip>
              ) : (
                button
              )}
            </form>
          );
        })}
      </div>

      {env.NEXT_PUBLIC_FEATURE_AUTH_RESEND_ENABLED && <MagicLinkContent />}
    </>
  );
}
