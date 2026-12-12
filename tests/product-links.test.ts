import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ProductSwitcher } from "../app/components/product-switcher";
import { isProductUrl, productLinks, products } from "../lib/product-links";

test("the product catalog matches the public Roles contract in order", () => {
  assert.deepEqual(
    products.map(({ id, label, url }) => [id, label, url]),
    [
      ["roles", "Roles", "https://roles.bittrees.org"],
      ["workflows", "Workflows", "https://workflow.bittrees.org"],
      ["crm", "CRM", "https://crm.bittrees.org"],
      ["ai", "Bittrees AI", "https://ai.bittrees.org"],
    ],
  );
  for (const { id, url } of products) {
    assert.equal(isProductUrl(url), true);
    assert.deepEqual(
      productLinks(id)
        .filter((link) => link.current)
        .map((link) => link.id),
      [id],
    );
  }
});

test("unknown products and modified URLs are rejected", () => {
  assert.throws(() => productLinks("unknown"), RangeError);
  for (const value of [
    "https://workflows.bittrees.org",
    "http://roles.bittrees.org",
    "https://user@roles.bittrees.org",
    "https://crm.bittrees.org/",
    "https://crm.bittrees.org?workspace=private",
    "https://ai.bittrees.org#setup",
    null,
  ]) {
    assert.equal(isProductUrl(value), false);
  }
});

test("CRM is the only current text item and the other products open in new tabs", () => {
  const html = renderToStaticMarkup(createElement(ProductSwitcher));
  assert.match(html, /<summary[^>]*>Bittrees /);
  assert.match(html, /<nav aria-label="Bittrees products">/);
  assert.equal(html.match(/aria-current=/g)?.length, 1);
  assert.match(html, /<span[^>]*aria-current="page">CRM /);
  const links = html.match(/<a [^>]+>/g) ?? [];
  assert.equal(links.length, 3);
  assert.deepEqual(
    links.map((tag) => tag.match(/href="([^"]+)"/)?.[1]),
    [
      "https://roles.bittrees.org",
      "https://workflow.bittrees.org",
      "https://ai.bittrees.org",
    ],
  );
  for (const tag of links) {
    assert.match(tag, /target="_blank"/);
    assert.match(tag, /rel="noreferrer"/);
  }
});
