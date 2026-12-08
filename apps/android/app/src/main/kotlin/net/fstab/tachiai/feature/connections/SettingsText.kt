package net.fstab.tachiai.feature.connections

import net.fstab.tachiai.core.PickerLine
import net.fstab.tachiai.core.RouteSettingsLine
import net.fstab.tachiai.core.SettingsLine
import net.fstab.tachiai.core.pickerText
import net.fstab.tachiai.core.render
import net.fstab.tachiai.core.routeSettingsText
import net.fstab.tachiai.core.settingsText

// The settings screens', Routes' and picker's English comes from the shared
// core (#1317), which the web renders too.
internal fun SettingsLine.render(): String = settingsText(this).render()
internal fun RouteSettingsLine.render(): String = routeSettingsText(this).render()
internal fun PickerLine.render(): String = pickerText(this).render()
