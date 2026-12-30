import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

/**
 * Names the account behind `az devops login`, which `az account show` cannot see. The extension
 * picks the credential and asks Azure DevOps who it is, so the token never leaves its process.
 * `az devops invoke` cannot ask: it only knows areas the organization lists, and Location is not one.
 */
export const PAT_ACCOUNT_SCRIPT = `import json, os, sys

def account(organization):
    from azure.cli.core.extension import get_extension_path
    sys.path.insert(0, get_extension_path("azure-devops"))
    try:
        from azext_devops.dev.common import _credentials, config, services
    except ImportError:
        return {"status": "extension-missing"}
    if not organization:
        organization = config.azdevops_config.get("defaults", "organization", fallback="")
    if not organization and os.path.isfile(_credentials.ORGANIZATION_LIST_FILE):
        with open(_credentials.ORGANIZATION_LIST_FILE) as saved:
            urls = [line.strip().partition(":")[2] for line in saved]
        organization = next((url for url in urls if url.startswith("https://")), "")
    signed_in = "AZURE_DEVOPS_EXT_PAT" in os.environ or _credentials.get_credential(organization or None) is not None
    if not organization:
        return {"status": "organization-unknown" if signed_in else "signed-out"}
    if not signed_in:
        return {"status": "signed-out"}
    try:
        user = services.get_connection_data(organization).authenticated_user
    except Exception as error:
        if type(error).__name__ == "AzureDevOpsAuthenticationError":
            return {"status": "rejected"}
        raise
    name = ((user.properties or {}).get("Account") or {}).get("$value")
    # A rejected token can still answer 200, as the public identity.
    public = str(user.descriptor or "").lower().startswith("system:publicaccess")
    if public or not user.is_active or not name or name.lower() == "anonymous":
        return {"status": "rejected"}
    return {"status": "signed-in", "account": name}

try:
    result = account(sys.argv[1])
except BaseException:
    # The error could quote a request; its text is never printed.
    result = {"status": "unverified"}
sys.stdout.write("\\n" + json.dumps(result) + "\\n")
`;

const PatAccount = Schema.Union([
  Schema.Struct({ status: Schema.Literal("signed-in"), account: Schema.String }),
  Schema.Struct({
    status: Schema.Literals([
      "signed-out",
      "rejected",
      "organization-unknown",
      "extension-missing",
      "unverified",
    ]),
  }),
]);
export type AzureDevOpsPatAccount = typeof PatAccount.Type;

const decodePatAccount = Schema.decodeUnknownResult(Schema.fromJsonString(PatAccount));

/** The last line is the script's own; the extension may print before it. */
export function parsePatAccount(stdout: string): AzureDevOpsPatAccount {
  const decoded = decodePatAccount(stdout.trim().split(/\r?\n/u).at(-1) ?? "");
  return Result.isSuccess(decoded) ? decoded.success : { status: "unverified" };
}
