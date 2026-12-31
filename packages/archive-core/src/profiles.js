// Built-in statement column profiles (Israeli bank, Israeli card, generic English).
// Callers may pass their own profiles (same shape) to parseStatement.
export const PROFILES = [
  {
    "id": "generic-en",
    "label": "Generic English bank CSV (Date, Description, Amount)",
    "source": "bank",
    "columns": {
      "date": [
        "date",
        "posted date",
        "transaction date"
      ],
      "description": [
        "description",
        "payee",
        "memo"
      ],
      "amount": [
        "amount"
      ],
      "debit": [
        "debit",
        "withdrawal"
      ],
      "credit": [
        "credit",
        "deposit"
      ],
      "ref": [
        "reference",
        "id"
      ]
    },
    "date_order": "auto",
    "currency": "ILS",
    "amount_sign": "negative_is_expense"
  },
  {
    "id": "il-bank-generic",
    "label": "עו\"ש בנק ישראלי (מיפוי כללי) · Israeli bank current account, generic",
    "source": "bank",
    "note": "Generic header aliases seen in Israeli bank exports. Confirm against a real export of each bank before relying on it; edit or copy this file for a new layout.",
    "columns": {
      "date": [
        "תאריך",
        "תאריך פעולה",
        "תאריך רישום",
        "date"
      ],
      "value_date": [
        "תאריך ערך",
        "value date"
      ],
      "description": [
        "תיאור",
        "תאור",
        "הפעולה",
        "סוג פעולה",
        "פרטים",
        "description"
      ],
      "details": [
        "פרטים נוספים",
        "לטובת",
        "עבור",
        "details"
      ],
      "ref": [
        "אסמכתא",
        "אסמכתה",
        "reference"
      ],
      "debit": [
        "חובה",
        "בחובה",
        "debit"
      ],
      "credit": [
        "זכות",
        "בזכות",
        "credit"
      ],
      "balance": [
        "יתרה",
        "יתרה בש\"ח",
        "balance"
      ]
    },
    "date_order": "DMY",
    "currency": "ILS"
  },
  {
    "id": "il-card-generic",
    "label": "פירוט כרטיס אשראי ישראלי (מיפוי כללי) · Israeli credit card statement, generic",
    "source": "card",
    "note": "Generic header aliases seen in Israeli card statements. Confirm against a real export of each card company; edit or copy this file for a new layout.",
    "columns": {
      "date": [
        "תאריך עסקה",
        "תאריך רכישה",
        "תאריך",
        "transaction date"
      ],
      "charge_date": [
        "תאריך חיוב",
        "מועד חיוב",
        "charge date"
      ],
      "description": [
        "שם בית העסק",
        "שם בית עסק",
        "בית עסק",
        "merchant"
      ],
      "category": [
        "ענף",
        "קטגוריה",
        "category"
      ],
      "amount": [
        "סכום חיוב",
        "סכום החיוב",
        "סכום חיוב בש\"ח",
        "charged amount"
      ],
      "orig_amount": [
        "סכום עסקה",
        "סכום העסקה",
        "סכום עסקה מקורי",
        "amount"
      ],
      "currency": [
        "מטבע",
        "מטבע עסקה",
        "currency"
      ],
      "notes": [
        "הערות",
        "פירוט נוסף",
        "notes"
      ],
      "card": [
        "4 ספרות אחרונות",
        "כרטיס",
        "card"
      ]
    },
    "date_order": "DMY",
    "currency": "ILS",
    "amount_sign": "positive_is_expense"
  }
];
