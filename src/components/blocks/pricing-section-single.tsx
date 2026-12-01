import { Check } from "lucide-react";
import type React from "react";
import { Link } from "@/components/primitives/link-with-transition";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardFooter, CardHeader } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import type { PricingPlan } from "@/content/pricing/pricing-content";
import { cn } from "@/lib/utils";

interface PricingSectionSingleProps {
  plans?: PricingPlan[];
  plan?: PricingPlan;
  children?: React.ReactNode;
}

export function PricingSectionSingle({ plans, plan, children }: PricingSectionSingleProps) {
  // Use the provided single plan, or the first plan from the plans array
  const selectedPlan = plan || (plans?.length ? plans[0] : null);

  if (!selectedPlan) {
    return null;
  }

  const price =
    selectedPlan.price.monthly || selectedPlan.price.annually || selectedPlan.price.oneTime || 0;

  return (
    <div className="container mx-auto p-4">
      <Card className="mx-auto max-w-3xl gap-0 py-0">
        <CardHeader className="gap-y-4 p-8 text-center sm:p-12">
          <h2 className="text-3xl font-semibold sm:text-4xl">{selectedPlan.title}</h2>

          <div className="space-y-2">
            <div className="text-5xl font-semibold tracking-tight tabular-nums sm:text-6xl">
              ${price}
            </div>
            {selectedPlan.description && (
              <p className="pt-4 text-sm text-muted-foreground">{selectedPlan.description}</p>
            )}
          </div>
        </CardHeader>
        <CardContent className="space-y-8 p-8 sm:p-12">
          <Separator />

          <ul className="grid gap-4 sm:grid-cols-2">
            {selectedPlan.features.map((feature) => (
              <li key={feature} className="flex items-start gap-2">
                <Check className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
                <span className="text-base">{feature}</span>
              </li>
            ))}
          </ul>

          <div className="pt-4">
            {selectedPlan.isComingSoon ? (
              <Button disabled className="w-full">
                Coming soon
              </Button>
            ) : (
              <Link
                href={selectedPlan.href}
                className={cn(buttonVariants({ variant: "default", size: "lg" }), "w-full")}
              >
                Get {selectedPlan.title}
              </Link>
            )}
          </div>
        </CardContent>
        {children && (
          <CardFooter className="flex flex-col gap-4">
            <Separator />
            {children}
          </CardFooter>
        )}
      </Card>
    </div>
  );
}
