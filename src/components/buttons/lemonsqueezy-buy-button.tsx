"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { routes } from "@/config/routes";
import { siteConfig } from "@/config/site-config";
import { useSession } from "@/lib/auth/use-session";
import { logger } from "@/lib/logger";
import { cn } from "@/lib/utils";

declare global {
  interface Window {
    createLemonSqueezy: () => void;
    LemonSqueezy?: {
      Setup: ({ eventHandler }: { eventHandler: (event: LemonSqueezyEvent) => void }) => void;
      Url: {
        Close: () => void;
        Open: (url: string) => void;
      };
    };
  }
}

interface LemonSqueezyEvent {
  event: string;
  data: {
    order: {
      meta: {
        test_mode: boolean;
      };
      data: {
        id: string;
        attributes: {
          store_id: number;
          customer_id: number;
          identifier: string;
          order_number: number;
          user_name: string | null;
          user_email: string | null;
          currency: string;
          status: string;
          total: number;
          first_order_item: {
            id: number;
            order_id: number;
            product_id: number;
            variant_id: number;
            product_name: string;
            variant_name: string;
            price: number;
            test_mode: boolean;
          };
          test_mode: boolean;
        };
      };
    };
    custom_data?: {
      user_id?: string;
      user_email?: string;
    };
  };
}

// Helper function to manage body scroll
const toggleBodyScroll = (disable: boolean) => {
  if (disable) {
    // Store the current scroll position
    const scrollY = window.scrollY;
    document.body.style.position = "fixed";
    document.body.style.width = "100%";
    document.body.style.top = `-${scrollY}px`;
  } else {
    // Restore the scroll position
    const _scrollY = document.body.style.top;
    document.body.style.position = "";
    document.body.style.width = "";
    document.body.style.top = "";
    // window.scrollTo(0, Number.parseInt(scrollY || '0', 10) * -1); // THIS CAUSES A SCROLL BUG
  }
};

interface BuyButtonProps {
  className?: string;
  checkoutId?: string;
  storeId?: string;
}

export const BuyButton = ({ className, ...props }: BuyButtonProps) => {
  const checkoutId = props.checkoutId ?? "20b5b59e-b4c4-43b0-9979-545f90c76f28";
  const storeId = props.storeId ?? siteConfig.store.id;

  const { data: session } = useSession();
  const router = useRouter();
  const isScriptLoadedRef = useRef(false);

  // Stabilize session-dependent values
  const userId = session?.user?.id;
  const userEmail = session?.user?.email;

  // Memoize the event handler to prevent it from changing on every render
  const eventHandler = useCallback(
    (event: LemonSqueezyEvent) => {
      if (!event?.event?.startsWith("Checkout")) {
        return;
      }

      logger.info("Lemon Squeezy event received", {
        checkoutId,
        event: event.event,
        orderId: event.data?.order?.data?.id,
        userId,
      });

      switch (event.event) {
        case "Checkout.Success": {
          const orderData = event.data.order.data;

          logger.info("Purchase successful", {
            checkoutId,
            orderId: orderData.id,
            userId,
            orderData: {
              identifier: orderData.attributes.identifier,
              status: orderData.attributes.status,
              total: orderData.attributes.total,
              productName: orderData.attributes.first_order_item.product_name,
            },
          });

          // Close the overlay
          window.LemonSqueezy?.Url.Close();
          // Re-enable scrolling
          toggleBodyScroll(false);

          // The payment row is written by the Lemon Squeezy `order_created`
          // webhook, which verifies the provider's HMAC signature first. This
          // handler used to call a server action that wrote the row from the
          // numbers in this event instead. Everything here arrives in the
          // browser, so it is a claim about an order and not proof of one, and
          // the action that trusted it was callable by anyone (LAC-5209).
          //
          // The webhook is a separate request from Lemon Squeezy and may land
          // after this redirect, so the success page has to read as "we have
          // your order" rather than "your access is live".
          const successUrl = new URL(routes.checkoutSuccess, window.location.origin);
          successUrl.searchParams.set("order_id", orderData.attributes.identifier);
          successUrl.searchParams.set("email", orderData.attributes.user_email ?? "");
          successUrl.searchParams.set("status", orderData.attributes.status);

          toast.success("Payment received! Setting up your account...");
          router.push(successUrl.toString());
          break;
        }
        case "Checkout.Closed": {
          logger.info("Checkout closed", {
            checkoutId,
            userId,
          });
          break;
        }
        default: {
          logger.info("Unknown event", {
            checkoutId,
            event: event.event,
          });
        }
      }

      toggleBodyScroll(false); // Re-enable scrolling
    },
    [checkoutId, userId, router]
  );

  useEffect(() => {
    // Prevent duplicate script loading
    if (isScriptLoadedRef.current) {
      return;
    }

    // Load Lemon.js script
    const script = document.createElement("script");
    script.src = "https://app.lemonsqueezy.com/js/lemon.js";
    script.defer = true;
    document.body.appendChild(script);

    script.onload = () => {
      // Initialize Lemon.js
      window.createLemonSqueezy?.();

      // Setup event handlers
      window?.LemonSqueezy?.Setup({
        eventHandler,
      });

      isScriptLoadedRef.current = true;
    };

    script.onerror = (error) => {
      logger.error("Error loading Lemon.js script", {
        checkoutId,
        error: error instanceof Event ? error.type : String(error),
      });
    };

    return () => {
      logger.info("Cleaning up BuyButton", { checkoutId });
      // Only remove script if it was added by this component
      if (script.parentNode) {
        document.body.removeChild(script);
      }
      toggleBodyScroll(false); // Ensure scrolling is re-enabled on unmount
      isScriptLoadedRef.current = false;
    };
  }, [checkoutId, eventHandler]);

  const handleClick = () => {
    logger.info("Buy button clicked", {
      checkoutId,
      userId,
      userEmail,
    });

    // Use the configured checkout URL from site config
    // This ensures we're using the correct variant ID for checkout
    const checkoutUrl = new URL(`https://${storeId}.lemonsqueezy.com/checkout/buy/${checkoutId}`);

    // Add success page URL
    const successUrl = new URL(routes.checkoutSuccess, window.location.origin);
    checkoutUrl.searchParams.set("checkout[success_url]", successUrl.toString());

    if (userEmail) {
      // Add user data
      checkoutUrl.searchParams.set("checkout[custom][user_email]", userEmail);
      if (userId) {
        checkoutUrl.searchParams.set("checkout[custom][user_id]", userId);
      }
      // Pre-fill the email field
      checkoutUrl.searchParams.set("checkout[email]", userEmail);
    }

    logger.info("Opening checkout", {
      checkoutId,
      userId,
      checkoutUrl: checkoutUrl.toString(),
    });

    // Disable scrolling before opening the overlay
    toggleBodyScroll(true);
    // Open the checkout overlay with dark theme
    checkoutUrl.searchParams.set("dark", "1");
    window.LemonSqueezy?.Url.Open(checkoutUrl.toString());
  };

  return (
    <Button onClick={handleClick} variant="default" className={cn(className)}>
      Get {siteConfig.title}
    </Button>
  );
};
