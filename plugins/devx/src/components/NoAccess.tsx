export default function NoAccess() {
  return (
    <div role="alert" className="flex h-full flex-col items-center justify-center gap-2 p-8 text-center">
      <h1 className="text-lg font-medium">You don't have access to Code</h1>
      <p className="max-w-md text-sm text-muted-foreground">
        Ask an administrator to give your account the <code className="font-mono">devx</code> role, then reload this
        page.
      </p>
    </div>
  );
}
