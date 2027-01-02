
"use client";

import Link from "next/link";
import Image from "next/image";
import { useEffect, useMemo, useState } from "react";

import { Product } from "@/lib/data";
import { useI18n } from "./I18n";

export default function ProductGrid() {
  const { t } = useI18n();

  const [liveProducts, setLiveProducts] = useState<Product[]>([]);
  const [isLoadingProducts, setIsLoadingProducts] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [search, setSearch] = useState("");
  const [refreshKey, setRefreshKey] = useState(0);

  useEffect(() => {
    let cancelled = false;
    let requestInFlight = false;
    let refreshRequested = false;

    async function loadProducts() {
      if (requestInFlight) {
        refreshRequested = true;
        return;
      }

      requestInFlight = true;

      try {
        const response = await fetch("/api/products", {
          cache: "no-store",
        });

        if (!response.ok) {
          throw new Error(`Erreur API : ${response.status}`);
        }

        const nextProducts = (await response.json()) as Product[];

        if (!Array.isArray(nextProducts)) {
          throw new Error("Réponse API des produits invalide.");
        }

        if (!cancelled) {
          setLiveProducts(nextProducts);
          setLoadError(false);
        }
      } catch (error) {
        console.error("Chargement du catalogue échoué :", error);

        if (!cancelled) {
          setLoadError(true);
        }
      } finally {
        requestInFlight = false;

        if (!cancelled) {
          setIsLoadingProducts(false);

          if (refreshRequested) {
            refreshRequested = false;
            void loadProducts();
          }
        }
      }
    }

    const refresh = () => {
      void loadProducts();
    };

    const refreshWhenVisible = () => {
      if (document.visibilityState === "visible") {
        refresh();
      }
    };

    // Initial request: once when the homepage loads.
    refresh();

    // Refresh only when the visitor returns to the tab.
    document.addEventListener("visibilitychange", refreshWhenVisible);

    // Keep the existing admin-to-shop update mechanism.
    let channel: BroadcastChannel | null = null;

    if ("BroadcastChannel" in window) {
      channel = new BroadcastChannel("fasrod-products");
      channel.onmessage = refresh;
    }

    return () => {
      cancelled = true;
      document.removeEventListener(
        "visibilitychange",
        refreshWhenVisible
      );
      channel?.close();
    };
  }, [refreshKey]);

  const filteredProducts = useMemo(() => {
    const value = search.trim().toLowerCase();

    if (!value) {
      return liveProducts;
    }

    return liveProducts.filter((product) => {
      return (
        product.name.toLowerCase().includes(value) ||
        product.category.toLowerCase().includes(value) ||
        product.desc.fr.toLowerCase().includes(value) ||
        product.desc.ar.toLowerCase().includes(value)
      );
    });
  }, [liveProducts, search]);

  return (
    <main className="wrap">
      <section
        className="drop-announcement"
        aria-labelledby="drop-announcement-title"
        dir="ltr"
      >
        <div className="drop-announcement-copy">
          <p className="drop-announcement-label">BIENTÔT DISPONIBLE</p>
          <Image
            src="/images/drop-10-janvier.jpeg"
            alt="Deux blousons en présentation"
            width={1344}
            height={756}
            sizes="(max-width: 760px) calc(100vw - 80px), 480px"
            className="drop-announcement-image"
            priority
          />
          <h2 id="drop-announcement-title">DROP 10 JANVIER</h2>
          <p className="drop-announcement-description">
            Une nouvelle sélection arrive bientôt.
          </p>
        </div>
        <div className="drop-announcement-date">
          <span aria-hidden="true">10</span>
          <time dateTime="2027-01-10">JANVIER 2027</time>
        </div>
        <span className="drop-announcement-watermark" aria-hidden="true">
          10
        </span>
      </section>

      <section className="catalog-header">
        <div>
          <p className="eyebrow">FASROD</p>

          <h1>{t("all")}</h1>

          <p className="muted catalog-count">
            {isLoadingProducts
              ? "Chargement des articles..."
              : `${filteredProducts.length} ${t("products")}`}
          </p>
        </div>

        <div className="search-box">
          <svg
            width="20"
            height="20"
            viewBox="0 0 24 24"
            fill="none"
            aria-hidden="true"
          >
            <path
              d="M21 21L16.65 16.65M19 11C19 15.4183 15.4183 19 11 19C6.58172 19 3 15.4183 3 11C3 6.58172 6.58172 3 11 3C15.4183 3 19 6.58172 19 11Z"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
            />
          </svg>

          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={t("search")}
            aria-label={t("search")}
          />

          {search && (
            <button
              type="button"
              className="clear-search"
              onClick={() => setSearch("")}
              aria-label="Clear search"
            >
              ×
            </button>
          )}
        </div>
      </section>

      {isLoadingProducts ? (
        <p className="muted">Chargement des articles...</p>
      ) : loadError ? (
        <div className="empty-search" role="alert">
          <h2>Impossible de charger les articles.</h2>
          <p className="muted">
            Vérifiez votre connexion puis réessayez.
          </p>
          <button
            type="button"
            className="btn"
            onClick={() => {
              setIsLoadingProducts(true);
              setRefreshKey((key) => key + 1);
            }}
          >
            Réessayer
          </button>
        </div>
      ) : filteredProducts.length > 0 ? (
        <div className="grid">
          {filteredProducts.map((p) => (
            <Link
              key={p.id}
              href={`/produit/${p.id}`}
              className="card"
            >
              <div className="card-image">
                {p.isPromo && (
                  <span className="promo-badge">PROMO</span>
                )}

                <Image
                  src={p.images[0]}
                  alt={p.name}
                  fill
                  sizes="(max-width: 760px) 50vw, 260px"
                />
              </div>

              <div className="info">
                <span className="muted category">
                  {p.category}
                </span>

                <b className="product-name">{p.name}</b>

                <div className="product-bottom">
                  <span>{p.price} DT</span>
                  <span className="arrow">→</span>
                </div>
              </div>
            </Link>
          ))}
        </div>
      ) : (
        <div className="empty-search">
          <div className="empty-icon">🔎</div>

          <h2>{t("noResults")}</h2>

          <p className="muted">{t("noResultsText")}</p>

          <button
            type="button"
            className="btn"
            onClick={() => setSearch("")}
          >
            {t("showAll")}
          </button>
        </div>
      )}
    </main>
  );
}
