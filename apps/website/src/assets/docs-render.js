// Only section.body contains trusted, authored HTML. Other fields are text.
const escapeText = (value) => String(value)
  .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;').replaceAll("'", '&#39;');

export function renderArticleBody(article) {
  return '<h1>' + escapeText(article.title) + '</h1>'
    + '<p class="doc-lead">' + escapeText(article.description) + '</p>'
    + article.sections.map((section) => {
      const id = escapeText(article.id + '-' + section.id);
      return '<section aria-labelledby="' + id + '"><h2 id="' + id + '">'
        + escapeText(section.title) + '</h2>' + section.body + '</section>';
    }).join('')
    + '<p class="doc-source">内容依据：' + escapeText(article.sources) + '</p>';
}
