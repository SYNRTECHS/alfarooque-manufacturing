'use strict';

/* The seller's structured Saudi national address (ZATCA Phase 2, BR-KSA-09 / -37 / -66), stored in acc_settings
   seller_* columns (migration v09). Validation mirrors the database CHECK constraints so the user sees a field
   message instead of a generic save failure. Nothing here invents a value: an empty field stays empty and the
   ZATCA check reports it. */

const FIELDS = {
  seller_street: { max: 120, en: 'Street name', ar: 'اسم الشارع' },
  seller_additional_street: { max: 120, en: 'Additional street', ar: 'الشارع الإضافي' },
  seller_building_number: { pattern: /^[0-9]{4}$/, en: 'Building number (4 digits)', ar: 'رقم المبنى (4 أرقام)' },
  seller_plot_identification: { pattern: /^[0-9]{4}$/, en: 'Additional number (4 digits)', ar: 'الرقم الإضافي (4 أرقام)' },
  seller_district: { max: 120, en: 'District', ar: 'الحي' },
  seller_city: { max: 120, en: 'City', ar: 'المدينة' },
  seller_postal_code: { pattern: /^[0-9]{5}$/, en: 'Postal code (5 digits)', ar: 'الرمز البريدي (5 أرقام)' },
};

/* Converts Arabic-Indic digits so "١٢٣٤" is accepted as 1234. */
const asciiDigits = s => s.replace(/[٠-٩]/g, d => String(d.charCodeAt(0) - 0x0660)).replace(/[۰-۹]/g, d => String(d.charCodeAt(0) - 0x06F0));

/* Returns { patch, errors }. Only keys present in body are touched; '' clears a field (stored as null). */
function validateSellerAddress(body) {
  const patch = {}; const errors = {};
  for (const [key, rule] of Object.entries(FIELDS)) {
    if (body[key] === undefined) continue;
    let value = asciiDigits(String(body[key] ?? '').trim());
    if (!value) { patch[key] = null; continue; }
    if (rule.pattern && !rule.pattern.test(value)) { errors[key] = rule.en; continue; }
    if (rule.max && value.length > rule.max) { errors[key] = `${rule.en}: at most ${rule.max} characters`; continue; }
    patch[key] = value;
  }
  return { patch, errors };
}

/* acc_settings row -> the address shape lib/zatcaPhase2.js expects, or null when nothing is stored. */
function sellerAddressFromSettings(s) {
  if (!s) return null;
  const a = {
    street: s.seller_street || null, additionalStreet: s.seller_additional_street || null, buildingNumber: s.seller_building_number || null,
    plotIdentification: s.seller_plot_identification || null, district: s.seller_district || null, city: s.seller_city || null,
    postalCode: s.seller_postal_code || null, countryCode: s.seller_country_code || 'SA',
  };
  return Object.entries(a).some(([k, v]) => k !== 'countryCode' && v) ? a : null;
}

/* Buyer national address on a sales invoice (migration v11). Normalises digits in place and returns field errors that
   mirror the database CHECKs; Saudi formats apply only when the country code is SA (the default). */
function normalizeBuyerAddress(body) {
  const errors = {};
  for (const k of ['customer_building_number', 'customer_plot_identification', 'customer_postal_code']) {
    if (typeof body[k] === 'string') body[k] = asciiDigits(body[k].trim());
  }
  if (typeof body.customer_country_code === 'string') body.customer_country_code = body.customer_country_code.trim().toUpperCase();
  const country = body.customer_country_code || 'SA';
  if (body.customer_country_code && !/^[A-Z]{2}$/.test(body.customer_country_code)) errors.customer_country_code = 'Country code must be two letters, such as SA.';
  if (country === 'SA' && body.customer_building_number && !/^[0-9]{4}$/.test(body.customer_building_number)) errors.customer_building_number = 'Buyer building number must be 4 digits.';
  if (country === 'SA' && body.customer_postal_code && !/^[0-9]{5}$/.test(body.customer_postal_code)) errors.customer_postal_code = 'Buyer postal code must be 5 digits.';
  if (body.customer_plot_identification && !/^[0-9]{4}$/.test(body.customer_plot_identification)) errors.customer_plot_identification = 'Buyer additional number must be 4 digits.';
  return errors;
}

module.exports = { FIELDS, validateSellerAddress, sellerAddressFromSettings, normalizeBuyerAddress };
