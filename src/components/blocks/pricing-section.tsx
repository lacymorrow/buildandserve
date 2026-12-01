import { ArrowRight, Check } from "lucide-react";
import { Link } from "@/components/primitives/link-with-transition";
import { buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { routes } from "@/config/routes";
import { siteConfig } from "@/config/site-config";
import { cn } from "@/lib/utils";

export function PricingSectionSingle() {
  return (
    <div className="relative min-h-[500px] w-full">
      <div className="container mx-auto px-4 py-24">
        <Card className="relative mx-auto max-w-3xl gap-0 overflow-hidden py-0">
          <CardHeader className="relative gap-y-4 p-8 text-center sm:p-12">
            <div className="flex items-center justify-center gap-2">
              <h2 className="text-3xl font-bold sm:text-4xl">{siteConfig.title}</h2>
            </div>

            <div className="space-y-2">
              <div className="flex items-center justify-center gap-3">
                <span className="text-2xl font-bold text-gray-400 line-through sm:text-3xl">
                  $250
                </span>
                <span className="text-4xl font-bold sm:text-5xl">$99</span>
              </div>
              <div className="inline-block rounded-full bg-primary/10 px-4 py-1 text-primary">
                Limited Time Offer - 60% OFF
              </div>
            </div>
          </CardHeader>

          <CardContent className="relative space-y-8 p-8 sm:p-12">
            <div className="grid gap-6 sm:grid-cols-2">
              {[
                "Complete CI/CD Solution",
                "Premium Features",
                "Priority Support",
                "Advanced Integrations",
                "Regular Updates",
                "Commercial License",
                "Team Collaboration",
                "Custom Workflows",
              ].map((feature) => (
                <div key={feature} className="flex items-center gap-2">
                  <Check className="h-5 w-5 shrink-0 text-primary" />
                  <span className="text-base">{feature}</span>
                </div>
              ))}
            </div>

            <div className="pt-4">
              <Link
                href={routes.external.buy}
                className={cn(buttonVariants({ variant: "default" }), "w-full text-lg")}
              >
                Get Shipkit Now
              </Link>
            </div>

            <div className="mt-8 border-t pt-8 text-center text-sm text-muted-foreground">
              <p>
                Want to see what Shipkit can do?{" "}
                <a
                  href={routes.external.bones}
                  className="inline-flex items-center gap-1 text-primary hover:underline"
                >
                  Start with Shipkit Bones
                  <ArrowRight className="h-3 w-3" />
                </a>
              </p>
            </div>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
