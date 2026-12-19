/* Базова назва послуги без рівня й тривалості — як OlivaServiceGroups.parseName().cat */
module.exports = function catOf(name) {
  return String(name || "")
    .replace(/\s*\((Топ Майстер|Майстер|Експерт)\)/g, "")
    .replace(/\s*\(\s*\d+\s*(?:хв|год)\s*\)\s*$/, "")
    .replace(/\s+\d+\s*хв.*$/, "").replace(/\s+\d+\s*год.*$/, "")
    .trim();
};
