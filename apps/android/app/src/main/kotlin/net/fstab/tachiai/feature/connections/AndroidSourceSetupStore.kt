package net.fstab.tachiai.feature.connections

import android.content.Context
import java.io.File
import net.fstab.tachiai.platform.storage.AndroidPrivateSecretStore
import net.fstab.tachiai.platform.storage.PrivateAuthorizationSlot

internal fun sourceSetupStore(context: Context): SourceSetupStore = SourceSetupStore(
    AndroidPrivateSecretStore(context, PrivateAuthorizationSlot.SOURCE_SETUP),
    File(context.noBackupFilesDir, "source-setup.lock"),
)

internal fun providerSetupStore(context: Context): ProviderSetupStore = ProviderSetupStore(
    AndroidPrivateSecretStore(context, PrivateAuthorizationSlot.PROVIDER_SETUP),
    File(context.noBackupFilesDir, "provider-setup.lock"),
)

internal fun providerInstanceStore(context: Context, reuseReadKey: Boolean = false): ProviderInstanceStore = ProviderInstanceStore(
    AndroidPrivateSecretStore(context, PrivateAuthorizationSlot.MODEL_PROVIDER_REGISTRY, reuseReadKey),
    File(context.noBackupFilesDir, "provider-instances.lock"),
    mutated = { net.fstab.tachiai.provider.abema.account.AndroidAbemaRenewalJobs.changed(context.applicationContext) },
    legacyRecord = AndroidPrivateSecretStore(context, PrivateAuthorizationSlot.PROVIDER_INSTANCES),
)

internal fun legacyProviderSettings(context: Context) =
    LegacySetups(providerSetupStore(context).record(), sourceSetupStore(context).record())
