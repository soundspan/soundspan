import type { Metadata, Viewport } from "next";
import localFont from "next/font/local";
import Script from "next/script";
import { connection } from "next/server";
import "./globals.css";
import { AuthProvider } from "@/lib/auth-context";
import { FeaturesProvider } from "@/lib/features-context";
import { ToastProvider } from "@/lib/toast-context";
import { DownloadProvider } from "@/lib/download-context";
import { ConditionalAudioProvider } from "@/components/providers/ConditionalAudioProvider";
import { AuthenticatedLayout } from "@/components/layout/AuthenticatedLayout";
import { QueryProvider } from "@/lib/query-client";
import { DeviceLibraryProvider } from "@/features/device-library/components/DeviceLibraryProvider";
import { ServiceWorkerRegistration } from "@/components/ServiceWorkerRegistration";
import { GlobalErrorBoundary } from "@/components/providers/GlobalErrorBoundary";
import { Toaster } from "sonner";
import {
    BRAND_DESCRIPTION,
    BRAND_METADATA_TITLE,
    BRAND_NAME,
} from "@/lib/brand";

// Self-hosted latin variable instance (weights 300-800) of the same font the
// build previously fetched from Google at build time - CI must not depend on
// fonts.gstatic.com availability. License: assets/fonts/OFL-Montserrat.txt.
const montserrat = localFont({
    src: "../assets/fonts/montserrat-latin-wght-normal.woff2",
    weight: "300 800",
    style: "normal",
    display: "swap",
    variable: "--font-montserrat",
});

const polea = localFont({
    src: "../assets/fonts/Polea Extra Bold DEMO.otf",
    display: "swap",
    variable: "--font-polea",
});

// Viewport configuration - separate export for Next.js 14+
export const viewport: Viewport = {
    width: "device-width",
    initialScale: 1,
    viewportFit: "cover",
    themeColor: "#000000",
};

export const metadata: Metadata = {
    title: BRAND_METADATA_TITLE,
    description: BRAND_DESCRIPTION,
    manifest: "/manifest.webmanifest",
    icons: {
        icon: "/assets/images/soundspan-favicon.ico",
        apple: [
            { url: "/assets/icons/icon-192.webp", sizes: "192x192" },
            { url: "/assets/icons/icon-512.webp", sizes: "512x512" },
        ],
    },
    appleWebApp: {
        capable: true,
        statusBarStyle: "black-translucent",
        title: BRAND_NAME,
    },
};

/**
 * Renders the RootLayout component.
 */
export default async function RootLayout({
    children,
}: Readonly<{
    children: React.ReactNode;
}>) {
    // A fresh CSP nonce is generated for every document request. Dynamic
    // rendering lets Next attach that request nonce to its runtime scripts.
    await connection();

    return (
        <html lang="en">
            <body
                className={`${montserrat.variable} ${polea.variable} antialiased`}
                style={{ fontFamily: "var(--font-montserrat)" }}
            >
                <Script src="/runtime-config" strategy="beforeInteractive" />
                <div className="titlebar-strip" aria-hidden="true" />
                <GlobalErrorBoundary>
                    <AuthProvider>
                        <ServiceWorkerRegistration />
                        <FeaturesProvider>
                            <QueryProvider>
                                <DownloadProvider>
                                    <DeviceLibraryProvider>
                                        <ConditionalAudioProvider>
                                            <ToastProvider>
                                                <AuthenticatedLayout>
                                                    {children}
                                                </AuthenticatedLayout>
                                            </ToastProvider>
                                        </ConditionalAudioProvider>
                                    </DeviceLibraryProvider>
                                </DownloadProvider>
                            </QueryProvider>
                        </FeaturesProvider>
                    </AuthProvider>
                </GlobalErrorBoundary>
                <Toaster
                    theme="dark"
                    position="top-right"
                    offset={{ top: "calc(24px + var(--titlebar-height))" }}
                    mobileOffset={{
                        top: "calc(16px + var(--titlebar-height))",
                    }}
                    toastOptions={{ style: { zIndex: 10020 } }}
                />
            </body>
        </html>
    );
}
