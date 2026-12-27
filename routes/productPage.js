const express = require("express");

const { cleanText } = require("../config");
const { getDesignBySlug } = require("../services/designService");
const { asyncHandler } = require("../utils/http");

const router = express.Router();
const BASE_URL = "https://www.ajartivo.in";
const PRODUCT_TEMPLATE_URL = BASE_URL + "/product.html";
const TEST_PRODUCT_SLUGS = new Set(["test-2", "test-payment"]);
let productTemplatePromise = null;

router.get("/product/:slug", asyncHandler(async function (req, res) {
    const slug = normalizeSlug(req.params.slug);
    if (!slug) {
        res.status(404).type("text/plain").send("Product not found.");
        return;
    }

    const design = await getDesignBySlug(slug);
    const template = await getProductTemplate();
    const isTestProduct = TEST_PRODUCT_SLUGS.has(slug);
    const isMissing = !design;
    const html = renderProductPage(template, design, slug, {
        noindex: isMissing || isTestProduct
    });

    res.status(isMissing ? 404 : 200);
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", isMissing || isTestProduct
        ? "no-store"
        : "public, max-age=60, s-maxage=300, stale-while-revalidate=600");
    res.send(html);
}));

async function getProductTemplate() {
    if (!productTemplatePromise) {
        productTemplatePromise = fetch(PRODUCT_TEMPLATE_URL, {
            headers: { "Accept": "text/html" },
            signal: AbortSignal.timeout(8000)
        }).then(async function (response) {
            if (!response.ok) {
                throw new Error("Product page template returned HTTP " + response.status + ".");
            }
            const html = await response.text();
            if (!html.includes("</head>") || !html.includes('id="productJsonLd"')) {
                throw new Error("Product page template is incomplete.");
            }
            return html;
        }).catch(function (error) {
            productTemplatePromise = null;
            throw error;
        });
    }
    return productTemplatePromise;
}

function renderProductPage(template, design, requestedSlug, options) {
    const noindex = options && options.noindex === true;
    const title = design ? cleanText(design.title) || "AJartivo Design" : "Product Not Found";
    const canonicalUrl = BASE_URL + "/product/" + encodeURIComponent(requestedSlug);
    const image = design ? normalizeImageUrl(design.image_url) : "";
    const description = design
        ? buildMetaDescription(design)
        : "The requested design could not be found on AJartivo.";

    let html = String(template || "");
    html = replaceTitle(html, title + " - AJartivo");
    html = replaceMeta(html, "name", "description", description);
    html = replaceMeta(html, "name", "robots", noindex ? "noindex,follow" : "index,follow");
    html = replaceMeta(html, "property", "og:type", "product");
    html = replaceMeta(html, "property", "og:title", title + " - AJartivo");
    html = replaceMeta(html, "property", "og:description", description);
    html = replaceMeta(html, "property", "og:url", canonicalUrl);
    html = replaceMeta(html, "property", "og:site_name", "AJartivo");
    html = replaceMeta(html, "name", "twitter:card", "summary_large_image");
    html = replaceMeta(html, "name", "twitter:title", title + " - AJartivo");
    html = replaceMeta(html, "name", "twitter:description", description);

    if (image) {
        html = replaceMeta(html, "property", "og:image", image);
        html = replaceMeta(html, "property", "og:image:alt", title);
        html = replaceMeta(html, "name", "twitter:image", image);
        html = replaceMeta(html, "name", "twitter:image:alt", title);
    }

    html = replaceCanonical(html, canonicalUrl);
    html = replaceElementText(html, "productTitle", title);
    html = replaceElementText(html, "productDescription", description);
    html = replaceElementText(html, "breadcrumbTitle", title);

    if (image) {
        html = replaceImage(html, "mainImage", image, title);
        html = replaceImage(html, "lightboxImage", image, title + " preview");
    }

    const jsonLd = design && !noindex
        ? buildProductJsonLd(design, title, description, canonicalUrl, image)
        : {};
    html = html.replace(
        /(<script\b[^>]*id=["']productJsonLd["'][^>]*>)[\s\S]*?(<\/script>)/i,
        function (_match, opening, closing) {
            const json = Object.keys(jsonLd).length
                ? JSON.stringify(jsonLd).replace(/</g, "\\u003c")
                : "";
            return opening + json + closing;
        }
    );

    return html;
}

function buildProductJsonLd(design, title, description, url, image) {
    const rawPrice = Number(design.price || 0);
    const price = Number.isFinite(rawPrice) ? Math.max(0, rawPrice) : 0;
    const offer = {
        "@type": "Offer",
        "url": url,
        "priceCurrency": "INR",
        "price": price,
        "availability": design.is_free === true || price <= 0
            ? "https://schema.org/InStock"
            : "https://schema.org/PreOrder"
    };
    const schema = {
        "@context": "https://schema.org/",
        "@type": "Product",
        "name": title,
        "description": description,
        "category": cleanText(design.category) || undefined,
        "brand": { "@type": "Brand", "name": "AJartivo" },
        "url": url,
        "offers": offer
    };

    if (cleanText(design.id)) schema.productID = cleanText(design.id);
    if (cleanText(design.slug)) schema.sku = cleanText(design.slug);
    if (image) schema.image = [image];
    return schema;
}

function buildMetaDescription(design) {
    const title = cleanText(design.title) || "AJartivo design";
    const category = cleanText(design.category).toUpperCase();
    let description = cleanText(design.description)
        .replace(/^product description\s*/i, "")
        .replace(/^[“”"']+/, "")
        .replace(/\s+/g, " ")
        .trim();

    if (!description || /high-quality design file with clean and professional layout/i.test(description)) {
        description = title + " is an editable " + (category || "design") +
            " asset from AJartivo. View the preview and choose access for your creative project.";
    }
    if (description.length > 158) {
        let shortened = description.slice(0, 155);
        const lastSpace = shortened.lastIndexOf(" ");
        if (lastSpace > 110) shortened = shortened.slice(0, lastSpace);
        description = shortened.replace(/[.,;:!?-]+$/, "").trim() + ".";
    }
    return description;
}

function replaceTitle(html, title) {
    const replacement = "<title>" + escapeHtml(title) + "</title>";
    if (/<title\b[^>]*>[\s\S]*?<\/title>/i.test(html)) {
        return html.replace(/<title\b[^>]*>[\s\S]*?<\/title>/i, replacement);
    }
    return html.replace("</head>", replacement + "\n</head>");
}

function replaceMeta(html, attribute, key, value) {
    const safeKey = escapeHtml(key);
    const replacement = '<meta ' + attribute + '="' + safeKey + '" content="' + escapeHtml(value) + '">';
    const pattern = new RegExp("<meta\\b(?=[^>]*\\b" + attribute + "=\"" + key + "\")[^>]*>", "i");
    if (pattern.test(html)) return html.replace(pattern, replacement);
    return html.replace("</head>", replacement + "\n</head>");
}

function replaceCanonical(html, url) {
    const replacement = '<link rel="canonical" href="' + escapeHtml(url) + '">';
    const pattern = /<link\b(?=[^>]*\brel=["']canonical["'])[^>]*>/i;
    if (pattern.test(html)) return html.replace(pattern, replacement);
    return html.replace("</head>", replacement + "\n</head>");
}

function replaceElementText(html, id, value) {
    const pattern = new RegExp('(<([a-z0-9]+)\\b(?=[^>]*\\bid=["\\x27]' + id + '["\\x27])[^>]*>)[\\s\\S]*?(<\\/\\2>)', "i");
    if (!pattern.test(html)) return html;
    return html.replace(pattern, function (_match, opening, _tag, closing) {
        return opening + escapeHtml(value) + closing;
    });
}

function replaceImage(html, id, src, alt) {
    const pattern = new RegExp('<img\\b(?=[^>]*\\bid=["\\x27]' + id + '["\\x27])[^>]*>', "i");
    if (!pattern.test(html)) return html;
    return html.replace(pattern, function (tag) {
        let next = setAttribute(setAttribute(tag, "src", src), "alt", alt);
        if (id === "mainImage") {
            next = setAttribute(setAttribute(next, "loading", "eager"), "fetchpriority", "high");
        }
        return next;
    });
}

function setAttribute(tag, name, value) {
    const replacement = name + '="' + escapeHtml(value) + '"';
    const pattern = new RegExp("\\b" + name + "=\"[^\"]*\"", "i");
    if (pattern.test(tag)) return tag.replace(pattern, replacement);
    return tag.replace(/>$/, " " + replacement + ">");
}

function normalizeImageUrl(value) {
    const raw = cleanText(value);
    if (!raw) return "";
    try {
        const parsed = new URL(raw);
        return parsed.protocol === "https:" ? parsed.toString() : "";
    } catch (_error) {
        return "";
    }
}

function normalizeSlug(value) {
    return cleanText(value).toLowerCase()
        .replace(/[^a-z0-9-]/g, "")
        .replace(/-+/g, "-")
        .replace(/^-+|-+$/g, "");
}

function escapeHtml(value) {
    return String(value || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

module.exports = router;
