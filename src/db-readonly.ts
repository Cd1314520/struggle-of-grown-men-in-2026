// Import this before ./db in a script that only reads: ./db then opens the database read-only and never migrates it.
process.env["AUTO_APPLY_DB_READONLY"] = "1";
