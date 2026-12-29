import GalleryClient from "@/components/GalleryClient";
import SiteHeader from "@/components/SiteHeader";
import { ViewModeProvider } from "@/components/ViewModeContext";
import ViewModeToggle from "@/components/ViewModeToggle";
import Link from "next/link";

export default function Home() {
  return (
    <main className="min-h-screen">
      <ViewModeProvider>
        <SiteHeader
          active="cases"
          viewToggle={<ViewModeToggle />}
          awards={
            <nav aria-label="賞の一覧" className="flex flex-wrap items-baseline gap-x-[9px] text-[9px] tracking-widest uppercase leading-none text-gray-500">
              {[
                { href: "/awards/cannes", label: "Cannes Lions" },
                { href: "/awards/dad",    label: "D&AD"         },
                { href: "/awards/clio",   label: "Clio"         },
                { href: "/awards/acc",    label: "ACC"          },
                { href: "/awards/spikes", label: "Spikes Asia"  },
                { href: "/awards/ars",    label: "Ars Electronica" },
                { href: "/awards/setouchi", label: "瀬戸内国際芸術祭" },
              ].map((item, i, arr) => (
                <span key={item.href} className="flex items-baseline gap-x-[9px]">
                  <Link
                    href={item.href}
                    className="hover:text-gray-900 transition-colors"
                  >
                    {item.label}
                  </Link>
                  {i < arr.length - 1 && <span className="text-gray-300">/</span>}
                </span>
              ))}
            </nav>
          }
        />

        <GalleryClient />
      </ViewModeProvider>
    </main>
  );
}
